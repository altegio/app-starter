import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { config } from '../src/config.ts';
import { Store } from '../src/store/index.ts';
import { createApp } from '../src/server.ts';
import { webhookSignature } from '../src/signatures.ts';
import type { Event } from '../src/state.ts';
export const settings=()=>config({ALTEGIO_APP_ID:'42',ALTEGIO_WEBHOOK_SECRET:'whsec_'+randomBytes(32).toString('base64')});
export function event(type='created',location=1,second=1): Event { return {type:'installation.'+type,created_at:`2026-11-20T09:12:${String(second).padStart(2,'0')}Z`,data:{marketplace_app_id:42,location_id:location}}; }
export function apply(store: Store, type='created',location=1,second=1,id=`${type}-${location}-${second}`) { const e=event(type,location,second); return store.receive(id,e,Buffer.from(JSON.stringify(e))); }
export async function running(handler?: Parameters<typeof createApp>[3]) {
  const cfg=settings(), store=new Store(':memory:'), logs: object[]=[];
  const app=createApp(cfg,store,row=>logs.push(row),handler);
  app.server.listen(0,'127.0.0.1'); await once(app.server,'listening');
  const base=`http://127.0.0.1:${(app.server.address() as {port:number}).port}`;
  async function send(e: unknown=event(), options: {id?:string;timestamp?:number;signature?:string;raw?:string;headers?:Record<string,string>}={}) {
    const body=options.raw ?? JSON.stringify(e), id=options.id || 'evt_default', timestamp=options.timestamp ?? Math.floor(Date.now()/1000);
    return fetch(base+'/webhooks/altegio',{method:'POST',headers:{'webhook-id':id,'webhook-timestamp':String(timestamp),'webhook-signature':options.signature ?? webhookSignature(cfg.key,id,timestamp,body),...options.headers},body});
  }
  return {cfg,store,logs,app,base,send,close:async()=>{await app.drain();await new Promise<void>(r=>app.server.close(()=>r()));store.close();}};
}
