import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Config } from '../src/config.ts';
import { positiveId } from '../src/config.ts';
import { webhookSignature } from '../src/signatures.ts';
import { SafeError } from '../src/errors.ts';
const dir = new URL('../samples/events/',import.meta.url);
export const samples = () => readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>n.slice(0,-5));
export function localURL(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new SafeError('invalid_url','Only loopback HTTP addresses are allowed.',2); }
  if (url.protocol !== 'http:' || !['127.0.0.1','[::1]','localhost'].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw new SafeError('non_local_url','Only loopback HTTP addresses are allowed (127.0.0.1, ::1, localhost).',2);
  // Pin localhost to loopback; do not rely on DNS or follow redirects.
  if (url.hostname === 'localhost') url.hostname='127.0.0.1';
  return url;
}
export function sampleEvent(name: string, appId: number, location: number) {
  if (!samples().includes(name)) throw new SafeError('unknown_sample','Unknown sample. Run send-test-event --list.',2);
  const sample=JSON.parse(readFileSync(new URL(`${name}.json`,dir),'utf8'));
  return JSON.parse(sample.raw_body.replaceAll('{app_id}',String(appId)).replaceAll('{location_id}',String(location)));
}
export async function sendSample(config: Config, name: string, location: number, rawURL: string, expect = true) {
  if (!samples().includes(name)) throw new SafeError('unknown_sample','Unknown sample. Run send-test-event --list.',2);
  if (!positiveId(location)) throw new SafeError('invalid_location','--location must be a positive integer.',2);
  const url=localURL(rawURL), sample = JSON.parse(readFileSync(new URL(`${name}.json`,dir),'utf8'));
  const body = sample.raw_body.replaceAll('{app_id}',String(config.appId)).replaceAll('{location_id}',String(location));
  const id = 'evt_sample_'+randomUUID(); // Fresh per invocation; duplicate uses this same id twice.
  const deliveries: {status:number;outcome:string}[] = [];
  for (let i=0;i<sample.deliveries;i++) {
    const timestamp=Math.floor(Date.now()/1000)+sample.signing.timestamp_offset_s;
    const key=Buffer.from(config.key);
    if (sample.signing.key==='wrong') key[0]^=255;
    const signature=webhookSignature(key,id,timestamp,body);
    let response: Response;
    try { response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/json','webhook-id':id,'webhook-timestamp':String(timestamp),'webhook-signature':signature},body}); }
    catch { throw new SafeError('unreachable','No answer at local starter. Start npm start or check --url; redirects are refused.',4); }
    let data: any; try { data=await response.json(); } catch { data={}; }
    const outcome = ['accepted','duplicate','ignored','invalid_signature','timestamp_out_of_range','app_id_mismatch','malformed_body'].find(s=>s===data?.status || s===data?.error) || 'unexpected_response';
    deliveries.push({status:response.status,outcome});
    if (expect && (response.status !== sample.expect.statuses[i] || outcome !== sample.expect.body_status[i])) {
      let message = `Unexpected sample response: HTTP ${response.status} (${outcome}).`;
      if (outcome==='invalid_signature') message='The running app may use another webhook secret. Restart after rotation.';
      if (outcome==='timestamp_out_of_range') message='The running app rejected the timestamp. Check the system clock.';
      if (response.status===404) message='Local starter answered 404. Check the webhook path.';
      if (response.status>=500) message='Local starter failed; check its log and database permissions.';
      if (sample.expect.statuses[i]===401 && response.ok) message='The app accepted a negative sample; it must answer 401.';
      throw new SafeError('sample_mismatch',message,5);
    }
  }
  return {sample:name,deliveries,expectedEffects:sample.expect.effects};
}
