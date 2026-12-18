import { framePage } from './frame-page.ts';
import { createServer } from 'node:http';
import type { Config } from './config.ts';
import { positiveId } from './config.ts';
import { verifyWebhook, verifyLink } from './signatures.ts';
import { SafeError } from './errors.ts';
import { Store } from './store/index.ts';
import { handleEvent } from './app/handlers.ts';
import { tokenProvider } from './platform/token.ts';
import { installationClient } from './platform/installations.ts';
import type { InstallationClient } from './platform/installations.ts';
import { checkInstallation } from './reconcile.ts';
import { eventTypes } from './state.ts';
import type { Event } from './state.ts';
/** A handler held for an unconfirmed state is taken again in a later batch of the same drain up to this many times;
 * after that a later drain starts by a timer that does not keep the process alive. */
export const HELD_BATCHES = 3, HELD_RETRY_MS = 1000;
export function createApp(config: Config, store: Store, log: (row: object)=>void = row=>console.log(JSON.stringify(row)), handler = handleEvent, getLocationToken = tokenProvider(config,store), installations: InstallationClient | null = installationClient(config)) {
  let draining: Promise<void> | undefined;
  const drain = () => draining ||= (async()=> {
    const seen = new Set<string>(), holds = new Map<string, number>(), failedRevisions = new Set<string>();
    let retryLater = false;
    /** True when the handler may run: the state is confirmed for the current revision, the Location is closed locally,
     * or the read failed (event-derived state). False when readings were superseded twice by newer events. */
    const ready = async (locationId: number) => {
      if (!installations || store.state(locationId).confirmed) return true;
      const {generation, events} = store.revision(locationId), key = `${locationId}:${generation}:${events}`;
      if (failedRevisions.has(key)) return true;
      const first = await checkInstallation(store,installations,locationId,log);
      if (first === 'failed') failedRevisions.add(key);
      if (first !== 'superseded') return true;
      return ['saved','skipped'].includes(await checkInstallation(store,installations,locationId,log));
    };
    while (true) {
      const batch = store.pending().filter(item => !seen.has(item.id));
      if (!batch.length) break;
      for (const item of batch) {
      seen.add(item.id);
      const locationId = item.event.data.location_id;
      if (config.locationId && locationId !== config.locationId) continue;
      const generation = store.generationOf(item.event);
      const earlier = () => { if (store.state(locationId).generation === generation) return false; store.done(item.id); log({ts:new Date().toISOString(),level:'info',msg:'handler.skipped',outcome:'earlier_installation',locationId}); return true; };
      if (earlier()) continue;
      if (!await ready(locationId)) {
        const count = (holds.get(item.id) ?? 0) + 1;
        holds.set(item.id, count);
        if (count < HELD_BATCHES) seen.delete(item.id); else retryLater = true;
        log({ts:new Date().toISOString(),level:'warn',msg:'handler.held',outcome:'pending',locationId});
        continue;
      }
      if (earlier()) continue;
      const current = () => { if (store.state(locationId).generation !== generation) throw new SafeError('installation_replaced'); };
      try { await handler({webhookId:item.id,event:item.event,getLocationToken:async()=>{ current(); const token = await getLocationToken(locationId); current(); return token; },location:()=>store.forLocation(locationId,generation)}); store.done(item.id); }
      catch { log({ts:new Date().toISOString(),level:'error',msg:'handler.failed',outcome:'pending'}); }
      }
    }
    if (retryLater) setTimeout(() => { void drain(); }, HELD_RETRY_MS).unref();
  })().catch(()=>{log({level:'error',msg:'handler.recovery_failed',outcome:'pending'});}).finally(()=>{draining=undefined;});
  const server = createServer(async(req,res)=> {
    const reply = (status: number, body: object|string, html = false) => { res.writeHead(status, {'Content-Type':html?'text/html; charset=utf-8':typeof body === 'string'?'text/plain; charset=utf-8':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}); res.end(typeof body==='string'?body:JSON.stringify(body)); };
    let metadata: {eventType: string; locationId: number|null} = {eventType:'unknown',locationId:null};
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/healthz') { reply(200,{status:'ok'}); return; }
      if (url.pathname === '/setup' || url.pathname === '/frames/client') {
        res.setHeader('Content-Security-Policy', `frame-ancestors ${config.erpOrigins.join(' ')}`);
        if (req.method !== 'GET') { reply(405,{error:'method_not_allowed'}); return; }
        const frame = url.pathname === '/frames/client';
        const pageReply = (status: number, text: string) => {
          if (!frame) { reply(status,text); return; }
          const page = framePage(text,config.erpOrigins);
          res.setHeader('Content-Security-Policy',page.csp);
          reply(status,page.html,true);
        };
        try {
          const target = req.url || '';
          const raw = target.includes('?') ? target.slice(target.indexOf('?')+1) : '';
          const ids = verifyLink(config.key,raw,frame?'frame':'setup',undefined,config.linkMaxAgeSeconds);
          pageReply(200,ids.map(id=>{ const state=store.state(id); return `Location ${id}: ${state.uncertain ? 'uncertain' : state.state}`; }).join('\n'));
        } catch(e) { pageReply(401, e instanceof SafeError ? e.code : 'invalid_link'); }
        return;
      }
      if (url.pathname !== '/webhooks/altegio') { reply(404,{error:'not_found'}); return; }
      if (req.method !== 'POST') { reply(405,{error:'method_not_allowed'}); return; }
      const chunks: Buffer[] = []; let size=0;
      for await (const chunk of req) { size += chunk.length; if (size>65536) { reply(413,{error:'body_too_large'}); return; } chunks.push(Buffer.from(chunk)); }
      const raw = Buffer.concat(chunks);
      try { verifyWebhook(config.key,req.headers,raw); } finally {
      // Only allowlisted types and numeric IDs enter logs, even for rejected signatures.
      try { const candidate = JSON.parse(raw.toString('utf8')); metadata = {
        eventType: eventTypes.includes(candidate?.type) ? candidate.type : 'unknown',
        locationId: Number.isSafeInteger(candidate?.data?.location_id) && positiveId(candidate.data.location_id) ? candidate.data.location_id : null
      }; } catch { /* malformed input has no safe metadata */ }
      }
      let event: Event;
      try {
        event = JSON.parse(raw.toString('utf8'));
        if (event && typeof event.type === 'string' && event.type && !(eventTypes as readonly string[]).includes(event.type)) {
          log({msg:'webhook.ignored',outcome:'ignored',...metadata}); reply(200,{status:'ignored'}); return;
        }
        if (!event || typeof event.type !== 'string' || !event.type || typeof event.created_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(event.created_at) || !Number.isFinite(Date.parse(event.created_at)) || new Date(event.created_at).toISOString().replace('.000Z','Z') !== event.created_at || !Number.isSafeInteger(event.data?.location_id) || !positiveId(event.data.location_id) || !Number.isSafeInteger(event.data?.marketplace_app_id) || !positiveId(event.data.marketplace_app_id)) throw Error();
      } catch { throw new SafeError('malformed_body'); }
      if (event.data.marketplace_app_id !== config.appId) throw new SafeError('app_id_mismatch');
      const result = store.receive(String(req.headers['webhook-id']), event, raw);
      log({ts:new Date().toISOString(),level:result.reused?'warn':'info',msg:result.reused?'webhook.id_reused_with_different_body':`webhook.${result.status}`,outcome:result.status,...metadata});
      reply(200,{status:result.status});
      void drain();
    } catch(e) {
      const code = e instanceof SafeError ? e.code : 'storage_unavailable';
      log({ts:new Date().toISOString(),level:'warn',msg:'webhook.rejected',outcome:code,...metadata});
      reply(e instanceof SafeError ? ['malformed_body','app_id_mismatch'].includes(code)?400:401 : 503,{error:code});
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  return {server,drain};
}
