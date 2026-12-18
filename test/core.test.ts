import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { vectors, selfCheck } from '../cli/check.ts';
import { signingKey } from '../src/config.ts';
import { sign, webhookSignature, verifyWebhook, verifyLink } from '../src/signatures.ts';
import { Store } from '../src/store/index.ts';
import { createApp } from '../src/server.ts';
import { reduce } from '../src/state.ts';
import { event, apply, running, settings } from './helpers.ts';

test('R4: both platform webhook reference vectors and all three partner-link vectors',()=>{
  for(const v of vectors.webhooks) assert.equal(webhookSignature(signingKey(v.secret),v.id,v.timestamp,v.body),v.signature);
  for(const v of vectors.links) assert.equal(sign(signingKey(vectors.webhooks[0].secret),v.payload),v.signature);
});
test('ERP client frame reference reaches the HTTP handler and binds the entire raw query',async t=>{
  const r=await running();
  try {
    r.cfg.key=signingKey(vectors.webhooks[0].secret);
    t.mock.method(Date,'now',()=>1795766430000);
    const {payload,signature}=vectors.links.find((v:{payload:string})=>v.payload.startsWith('frame.'));
    const raw=payload.slice('frame.'.length);
    const link=raw+'&signature='+signature;
    const get=(query:string)=>fetch(r.base+'/frames/client?'+query);
    const response=await get(link);
    assert.equal(response.status,200);
    assert.match(await response.text(),/Location 90211: unknown/);
    const signed=(q:string)=>q+'&signature='+sign(r.cfg.key,'frame.'+q);
    const custom=signed('tab=client%20notes%2fA&'+raw);
    assert.equal((await get(custom)).status,200);
    for(const bad of [
      link.replace('user_id=12345','user_id=12346'),link.replace('entity_id=7','entity_id=8'),link.replace('lang=en','lang=pt'),
      link.replace('user_team_member_id=15','user_team_member_id=17'),
      custom.replace('%20','+'),custom.replace('%2f','%2F'),
      link.replace('entity_type=client&entity_id=7','entity_id=7&entity_type=client'),
      link+'&extra=1',link+'&signature='+signature,raw,
      signed(raw+'&%65ntity_id=8'),signed('signature=bad&'+raw),
      signed(raw.replace('&entity_type=client','')),
      raw+'&signature='+sign(r.cfg.key,'frame.90211.12345.1795766400'),
    ]) assert.equal((await get(bad)).status,401,bad);
  } finally {await r.close();}
});
test('R2/R11: raw bytes, inclusive ±300 seconds, multiple signatures, secret rotation',()=>{
  const key=randomBytes(32),body=Buffer.from('{ "test": 1 }');
  for(const offset of [-301,-300,0,300,301]) {
    const headers={'webhook-id':'id','webhook-timestamp':String(1000+offset),'webhook-signature':webhookSignature(key,'id',1000+offset,body)};
    if(Math.abs(offset)>300) assert.throws(()=>verifyWebhook(key,headers,body,1000),/timestamp_out_of_range/);
    else assert.doesNotThrow(()=>verifyWebhook(key,headers,body,1000));
  }
  const headers={'webhook-id':'id','webhook-timestamp':'1000','webhook-signature':webhookSignature(key,'id',1000,body)};
  assert.throws(()=>verifyWebhook(randomBytes(32),headers,body,1000),/invalid_signature/);
  assert.throws(()=>verifyWebhook(key,headers,Buffer.from('{"test":1}'),1000),/invalid_signature/);
  verifyWebhook(key,{...headers,'webhook-signature':'v1,bad '+headers['webhook-signature']},body,1000);
});
test('R2/R3/R7: receiver decisions, concurrent duplicate, three failures, safe logs',async()=>{
  let calls=0; const r=await running(async()=>{calls++;});
  try {
    const responses=await Promise.all([r.send(),r.send()]);
    assert.deepEqual(responses.map(x=>x.status),[200,200]);
    assert.deepEqual((await Promise.all(responses.map(x=>x.json()))).map(x=>x.status).sort(),['accepted','duplicate']);
    await r.app.drain(); assert.equal(calls,1);
    assert.equal((await r.send(undefined,{signature:'v1,private-sensitive-signature'})).status,401);
    assert.equal((await r.send(undefined,{timestamp:1})).status,401);
    assert.equal((await r.send(undefined,{timestamp:Math.floor(Date.now()/1000)+600})).status,401);
    assert.equal((await r.send(undefined,{headers:{'webhook-timestamp':'no'}})).status,401);
    assert.equal((await r.send(undefined,{headers:{'webhook-id':''}})).status,401);
    assert.equal((await r.send(undefined,{headers:{'webhook-signature':''}})).status,401);
    const sent=Math.floor(Date.now()/1000);
    assert.equal((await r.send(undefined,{id:'evt_zero',timestamp:sent,headers:{'webhook-timestamp':'0'+sent}})).status,401);
    assert.equal((await r.send(undefined,{raw:'{' })).status,400);
    assert.equal((await r.send({...event(),data:{marketplace_app_id:99,location_id:1}})).status,400);
    assert.equal((await r.send({...event(),created_at:'2026-02-31T00:00:00Z'})).status,400);
    assert.equal((await r.send(undefined,{raw:'x'.repeat(65537)})).status,413);
    assert.equal((await fetch(r.base+'/webhooks/altegio')).status,405);
    assert.deepEqual(await (await r.send(event('new_type'),{id:'unknown'})).json(),{status:'ignored'});
    assert.deepEqual(await (await r.send(event('deleted'),{id:'evt_default'})).json(),{status:'duplicate'});
    assert.equal(r.store.state(1).state,'active');
    const logs=JSON.stringify(r.logs);
    for(const secret of [r.cfg.key.toString('base64'),'private-sensitive-signature','created_at']) assert.ok(!logs.includes(secret));
    assert.ok(logs.includes('id_reused_with_different_body'));
  } finally {await r.close();}
});
test('R5: entire state table, both tie rules and reordered freeze facts',()=>{
  const cases: [string[],string,boolean?][]=[
    [['created1'],'active'],[['created1','deleted2'],'deleted'],[['deleted2','created1'],'deleted'],[['deleted2','created3'],'active'],
    [['created1','frozen2','unfrozen3'],'active'],[['created1','unfrozen3','frozen2'],'active'],[['frozen2','created1'],'frozen'],
    [['frozen1','deleted2','created3'],'active'],[['paid2'],'unknown'],[['frozen2'],'unknown'],[['created1','deleted1'],'deleted',true],
    [['created1','frozen2','unfrozen2'],'frozen',true], [['created3','frozen2','unfrozen1'],'active']
  ];
  for(const [items,state,uncertain=false] of cases) {
    const events=items.map(x=>event(x.slice(0,-1),1,Number(x.slice(-1))));
    const a=reduce(events),b=reduce([...events].reverse()); assert.equal(a.state,state,items.join(',')); assert.equal(a.uncertain,uncertain); assert.deepEqual(a,b);
  }
});
test('R8/R10: separate Locations, frozen read only, stale handles and generations fail closed',()=>{
  const store=new Store(':memory:');
  try {
    apply(store,'created',1);apply(store,'created',2);
    const one=store.forLocation(1), two=store.forLocation(2);
    one.put('same','one');two.put('same','two');assert.equal(one.get('same'),'one');assert.equal(two.get('same'),'two');
    apply(store,'frozen',1,2);assert.equal(one.get('same'),'one');assert.throws(()=>one.put('same','x'),/location_frozen/);
    apply(store,'deleted',1,3);assert.throws(()=>one.get('same'),/location_deleted/);assert.throws(()=>store.forLocation(1),/location_deleted/);assert.equal(two.get('same'),'two');
    apply(store,'created',1,4);assert.equal(store.forLocation(1).get('same'),undefined);assert.throws(()=>one.get('same'),/location_state_unknown/);
    apply(store,'frozen',1,5);apply(store,'unfrozen',1,5);assert.throws(()=>store.forLocation(1),/location_state_unknown/);
  } finally {store.close();}
});
test('R3: inbox and pending handlers survive restart; failed handler remains retryable',async()=>{
  const dir=mkdtempSync(join(process.cwd(),'.check-'));
  try {
    let store=new Store(join(dir,'app.db'));apply(store);store.close();
    store=new Store(join(dir,'app.db'));
    let calls=0;
    const failed=createApp(settings(),store,()=>{},async()=>{calls++;throw Error('private');});
    await failed.drain();assert.equal(store.pending().length,1);store.close();
    store=new Store(join(dir,'app.db'));
    const recovered=createApp(settings(),store,()=>{},async()=>{calls++;});await recovered.drain();await recovered.drain();
    assert.equal(calls,2);assert.equal(store.pending().length,0);assert.equal(apply(store).status,'duplicate');store.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('R6 and client tab: valid signatures, refusal, age, no canary',async()=>{
  const r=await running();
  try {
    apply(r.store);r.store.forLocation(1).put('secret','PRIVATE_CANARY');
    const setup=await fetch(`${r.base}/setup?location_ids=1&signature=${sign(r.cfg.key,'setup.1')}`);
    assert.equal(await setup.text(),'Location 1: active');
    assert.equal((await fetch(`${r.base}/setup?location_ids=1&signature=bad`)).status,401);
    const now=Math.floor(Date.now()/1000);
    for(const [timestamp,valid,status] of [[now,true,200],[now,false,401],[now-43201,true,401]] as const) {
      const raw=`location_id=1&user_id=123&timestamp=${timestamp}&entity_type=client&entity_id=7`;
      const sig=valid?sign(r.cfg.key,'frame.'+raw):'bad';
      const response=await fetch(`${r.base}/frames/client?${raw}&signature=${sig}`);
      assert.equal(response.status,status);const text=await response.text();assert.ok(!text.includes('PRIVATE_CANARY'));if(status===200) assert.ok(text.includes('<pre>Location 1: active</pre>'));
    }
    const signedSetup=`location_ids=1&user_id=123&timestamp=${now}&signature=${sign(r.cfg.key,`setup.1.123.${now}`)}`;
    assert.equal((await fetch(r.base+'/setup?'+signedSetup)).status,200);
    assert.throws(()=>verifyLink(r.cfg.key,'location_ids=2,1&signature=bad','setup'),/invalid_link/);
    assert.throws(()=>verifyLink(r.cfg.key,signedSetup+'&user_id=999','setup'),/invalid_link/);
  } finally {await r.close();}
});
test('R12/R13: complete self-check, all samples and rule checks',async()=>{
  const results=await selfCheck(settings());assert.deepEqual(results.filter(x=>x.status==='fail'),[]);assert.ok(results.length>=20);
});
