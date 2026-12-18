import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { Store } from '../src/store/index.ts';
import { createApp } from '../src/server.ts';
import type { Config } from '../src/config.ts';
import { signingKey } from '../src/config.ts';
import { sign, verifyLink, webhookSignature } from '../src/signatures.ts';
import { sendSample } from './samples.ts';
import { checkRules } from './map.ts';
import { SafeError, safeError } from '../src/errors.ts';
export const vectors = JSON.parse(readFileSync(new URL('../test/vectors.json',import.meta.url),'utf8'));
export type Check = {id:string;group:string;status:'pass'|'fail'|'skip';message:string};
export async function selfCheck(config: Config, only?: string): Promise<Check[]> {
  const checks: Check[]=[];
  const check=async(id:string, group:string, fn:()=>unknown|Promise<unknown>)=> {
    try { await fn(); checks.push({id,group,status:'pass',message:'OK'}); }
    catch(e) { checks.push({id,group,status:'fail',message:safeError(e)}); }
  };
  const assert=(ok:unknown,message:string)=>{if(!ok) throw new SafeError('check.failed',message);};
  checks.push({id:'config.valid',group:'config',status:'pass',message:'Settings valid; values withheld.'});
  checks.push({id:'config.location',group:'config',status:'pass',message:config.locationId ? `ALTEGIO_LOCATION_ID limits work to Location ${config.locationId}; handlers of other Locations stay pending until it is unset. Samples below run without the limit.` : 'No Location limit: work runs for every Location.'});
  if (!only || only==='vectors') {
    for (const [i,v] of vectors.webhooks.entries()) await check(`vectors.webhook.${i}`,'vectors',()=>assert(webhookSignature(signingKey(v.secret),v.id,v.timestamp,v.body)===v.signature,'Webhook reference mismatch: sign id.timestamp.raw_body with decoded key.'));
    for (const [i,v] of vectors.links.entries()) await check(`vectors.link.${i}`,'vectors',()=>assert(sign(signingKey(vectors.webhooks[0].secret),v.payload)===v.signature,'Partner link reference mismatch.'));
    await check('vectors.frame','vectors',()=>{
      const frame=vectors.links.find((v:{payload:string})=>v.payload.startsWith('frame.'));
      const raw=frame.payload.slice('frame.'.length)+'&signature='+frame.signature;
      const ids=verifyLink(signingKey(vectors.webhooks[0].secret),raw,'frame',1795766430);
      assert(ids.length===1 && ids[0]===90211,'Client frame reference mismatch.');
    });
  }
  if (!only || only==='samples') await check('samples.instance','samples',async()=> {
    const temp=mkdtempSync(join(process.cwd(),'.check-'));
    let store: Store|undefined;
    let app: ReturnType<typeof createApp>|undefined;
    try {
      store=new Store(join(temp,'app.db'));
      const logs: object[]=[];
      let calls=0;
      app=createApp({...config,locationId:null},store,row=>logs.push(row),async()=>{calls++;},undefined,null);
      app.server.listen(0,'127.0.0.1'); await once(app.server,'listening');
      const address=app.server.address() as {port:number}, base=`http://127.0.0.1:${address.port}`;
      const sequence: [string,string][]=[['installation.created','active'],['installation.paid','active'],['installation.frozen','frozen'],['installation.unfrozen','active'],['installation.deleted','deleted'],['negative.bad-signature','deleted'],['negative.stale-timestamp','deleted'],['negative.future-timestamp','deleted'],['negative.duplicate','deleted']];
      for (const [name,state] of sequence) await check(`samples.${name}`,'samples',async()=> {
        const before=store!.stats(90211).effects, beforeCalls=calls;
        const result=await sendSample(config,name,90211,base+'/webhooks/altegio');
        await app!.drain();
        assert(store!.state(90211).state===state,`Expected ${state} after ${name}.`);
        assert(store!.stats(90211).effects-before===result.expectedEffects,'Unexpected durable effect count; duplicate must have one effect.');
        assert(calls-beforeCalls===result.expectedEffects,'Unexpected handler count; duplicate ran twice or handler missing.');
      });
      await check('samples.order.created-after-deleted','samples',async()=> {
        await sendSample(config,'installation.deleted',90215,base+'/webhooks/altegio');
        await sendSample(config,'installation.created',90215,base+'/webhooks/altegio');
        assert(store!.state(90215).state==='deleted','Late created reopened deleted installation.');
      });
      await check('setup.no-location-data','samples',async()=> {
        await sendSample(config,'installation.created',90300,base+'/webhooks/altegio');
        store!.forLocation(90300).put('canary','PRIVATE_LOCATION_CANARY');
        const response=await fetch(`${base}/setup?location_ids=90300&signature=${sign(config.key,'setup.90300')}`);
        const text=await response.text();
        assert(response.status===200 && text==='Location 90300: active' && !text.includes('PRIVATE_LOCATION_CANARY'),'Setup page disclosed data or wrong status.');
      });
      await check('logs.no-secrets','samples',()=> {
        const output=JSON.stringify(logs);
        assert(!output.includes(config.key.toString('base64')) && !output.includes('v1,') && !output.includes('PRIVATE_LOCATION_CANARY') && (!config.clientSecret || !output.includes(config.clientSecret)),'Logs contain sensitive material.');
      });
    } finally { if(app) {await app.drain(); await new Promise<void>(resolve=>app!.server.close(()=>resolve()));} store?.close(); rmSync(temp,{recursive:true,force:true}); }
  });
  if (!only || only==='rules') {
    await check('rules.map-markers','rules',()=>checkRules());
    checks.push({id:'rules.freshness',group:'rules',status:'skip',message:'Freshness needs network: npm run refresh-map -- --check.'});
  }
  return checks;
}
