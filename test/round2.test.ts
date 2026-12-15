import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { config, signingKey } from '../src/config.ts';
import { equal, sign, verifyLink, verifyWebhook, webhookSignature } from '../src/signatures.ts';
import { Store } from '../src/store/index.ts';
import { createApp } from '../src/server.ts';
import { recoverOnStart } from '../src/main.ts';
import { reduce } from '../src/state.ts';
import { settings, running, apply, event } from './helpers.ts';
// @ts-expect-error Scanner is deliberately dependency-free JavaScript.
import { scan } from '../cli/scan.mjs';

test('link window boundaries for frame and user setup; configurable age',()=>{
  const cfg=settings(),now=100000;
  for(const kind of ['frame','setup'] as const) for(const age of [43200,43201,-300,-301]) {
    const ts=now-age;
    const query=new URLSearchParams({[kind==='frame'?'location_id':'location_ids']:'1',user_id:'2',timestamp:String(ts),signature:sign(cfg.key,`${kind}.1.2.${ts}`)});
    if(age>43200 || age < -300) assert.throws(()=>verifyLink(cfg.key,query,kind,now),/timestamp_out_of_range/);
    else assert.deepEqual(verifyLink(cfg.key,query,kind,now),[1]);
    if(age===43200) assert.throws(()=>verifyLink(cfg.key,query,kind,now,3600),/timestamp_out_of_range/);
  }
  assert.equal(cfg.linkMaxAgeSeconds,43200);
  const env={ALTEGIO_APP_ID:'42',ALTEGIO_WEBHOOK_SECRET:'whsec_'+cfg.key.toString('base64')};
  assert.deepEqual(config({...env,ALTEGIO_ERP_ORIGINS:'https://one.example,https://two.example'}).erpOrigins,['https://one.example','https://two.example']);
  for(const origin of ['https://one.example/path',"https://one.example; unsafe",'http://one.example']) assert.throws(()=>config({...env,ALTEGIO_ERP_ORIGINS:origin}),/ALTEGIO_ERP_ORIGINS/);
  for(const age of ['-1','1.5','NaN']) assert.throws(()=>config({...env,ALTEGIO_LINK_MAX_AGE_SECONDS:age}),/ALTEGIO_LINK_MAX_AGE_SECONDS/);
  assert.equal(config({ALTEGIO_APP_ID:'42',ALTEGIO_WEBHOOK_SECRET:'whsec_'+cfg.key.toString('base64'),ALTEGIO_LINK_MAX_AGE_SECONDS:'600'}).linkMaxAgeSeconds,600);
});
test('frame and setup show all local states and CSP, never stored data',async()=>{
  const r=await running();
  try {
    apply(r.store,'created',1);r.store.forLocation(1).put('private','PRIVATE_CANARY');
    apply(r.store,'created',2);apply(r.store,'frozen',2,2);
    apply(r.store,'deleted',3);apply(r.store,'created',5);apply(r.store,'deleted',5);
    for(const [id,state] of [[1,'active'],[2,'frozen'],[3,'deleted'],[4,'unknown'],[5,'uncertain']] as const) {
      for(const kind of ['frame','setup']) {
        const ts=Math.floor(Date.now()/1000)-3600;
        const q=new URLSearchParams({[kind==='frame'?'location_id':'location_ids']:String(id),user_id:'2',timestamp:String(ts),signature:sign(r.cfg.key,`${kind}.${id}.2.${ts}`)});
        const res=await fetch(r.base+(kind==='frame'?'/frames/client':'/setup')+'?'+q);
        assert.equal(res.status,200);const text=await res.text();
        if(kind==='frame') assert.ok(text.includes(`<pre>Location ${id}: ${state}</pre>`));
        else assert.equal(text,`Location ${id}: ${state}`);
        if(kind==='frame') assert.match(res.headers.get('Content-Security-Policy')!,/^frame-ancestors https:\/\/app\.alteg\.io;/);
        else assert.equal(res.headers.get('Content-Security-Policy'),'frame-ancestors https://app.alteg.io');
      }
    }
    r.cfg.linkMaxAgeSeconds=60;
    for(const kind of ['frame','setup']) {
      const ts=Math.floor(Date.now()/1000)-120;
      const q=new URLSearchParams({[kind==='frame'?'location_id':'location_ids']:'1',user_id:'2',timestamp:String(ts),signature:sign(r.cfg.key,`${kind}.1.2.${ts}`)});
      assert.equal((await fetch(r.base+(kind==='frame'?'/frames/client':'/setup')+'?'+q)).status,401);
    }
    r.cfg.erpOrigins=['https://erp.example','https://other.example'];
    const res=await fetch(r.base+'/setup?location_ids=1&signature='+sign(r.cfg.key,'setup.1'));
    assert.equal(res.headers.get('Content-Security-Policy'),'frame-ancestors https://erp.example https://other.example');
  } finally {await r.close();}
});
test('raw noncompact webhook, unknown event without location, safe contextual logs and health headers',async()=>{
  const r=await running();
  try {
    assert.equal((await r.send(undefined,{raw:JSON.stringify(event(),null,2)})).status,200);
    assert.equal((await r.send({type:'new.event'},{id:'unknown'})).status,200);
    assert.equal((await r.send(event('frozen'),{signature:'v1,SECRET_CANARY'})).status,401);
    assert.ok(r.logs.some((x:any)=>x.outcome==='accepted' && x.eventType==='installation.created' && x.locationId===1));
    assert.ok(r.logs.some((x:any)=>x.outcome==='invalid_signature' && x.eventType==='installation.frozen' && x.locationId===1));
    const res=await fetch(r.base+'/healthz');assert.deepEqual(await res.json(),{status:'ok'});
    for(const [header,value] of [['cache-control','no-store'],['x-content-type-options','nosniff'],['referrer-policy','no-referrer']]) assert.equal(res.headers.get(header),value);
    const logs=JSON.stringify(r.logs);for(const value of ['SECRET_CANARY',r.cfg.key.toString('base64'),'created_at']) assert.ok(!logs.includes(value));
  } finally {await r.close();}
});
test('startup recovery, Location-bound handler token and pending read failure are tested',async()=>{
  const store=new Store(':memory:'),logs:object[]=[];apply(store,'created',9);
  let calls=0;
  const app=createApp(settings(),store,row=>logs.push(row),async context=>{
    assert.equal(context.event.data.location_id,9);
    assert.equal((await context.getLocationToken()).accessToken,'synthetic');calls++;
  },async id=>{assert.equal(id,9);return {accessToken:'synthetic',tokenType:'Bearer',scope:'',expiresAt:1};});
  try {
    await recoverOnStart(app,row=>logs.push(row));assert.equal(calls,1);assert.equal(store.pending().length,0);
    assert.deepEqual(logs,[{msg:'server.started'}]);
    store.pending=()=>{throw Error('SECRET_CANARY');};
    await app.drain();assert.deepEqual(logs.at(-1),{level:'error',msg:'handler.recovery_failed',outcome:'pending'});
  } finally {store.close();}
});
test('constant-time primitive, short key, freeze at creation, future webhook and signature cap',()=>{
  assert.equal(equal('a','aa'),false);assert.equal(equal('a','a'),true);assert.equal(equal('a','b'),false);
  assert.match(equal.toString(),/timingSafeEqual\(x,\s*y\)/);
  assert.throws(()=>signingKey('whsec_'+Buffer.alloc(23).toString('base64')),/fewer than 24/);
  assert.equal(reduce([event('created'),event('frozen')]).state,'frozen');
  const key=settings().key,body=Buffer.from('{}'),sig=webhookSignature(key,'id',1000,body);
  assert.throws(()=>verifyWebhook(key,{'webhook-id':'id','webhook-timestamp':'1000','webhook-signature':sig},body,699),/timestamp_out_of_range/);
  assert.throws(()=>verifyWebhook(key,{'webhook-id':'id','webhook-timestamp':'1000','webhook-signature':Array(9).fill(sig).join(' ')},body,1000),/too_many_signatures/);
});
test('scanner covers every credential prefix, exact vectors and tracked env via git inventory',()=>{
  const dir=mkdtempSync(join(process.cwd(),'.check-scan-'));
  const inventory=(_command:string,args:string[])=>{assert.equal(_command,'git');assert.deepEqual(args,['ls-files','-z','--cached','--others','--exclude-standard']);return '.env\0fixture.json\0';};
  try {
    writeFileSync(join(dir,'.env'),'');
    for(const prefix of ['ag_key','ag_at','ag_rt','ag_cs','whsec']) {
      writeFileSync(join(dir,'fixture.json'),prefix+'_'+'A'.repeat(32));assert.deepEqual(scan(dir,inventory),['fixture.json']);
    }
    const vectors=JSON.parse(readFileSync('test/vectors.json','utf8'));
    writeFileSync(join(dir,'fixture.json'),JSON.stringify(vectors));assert.deepEqual(scan(dir,inventory),[]);
    writeFileSync(join(dir,'.env'),'KEY='+ 'ag_at'+'_'+'B'.repeat(32));assert.deepEqual(scan(dir,inventory),['.env']);
    // Build a minimal isolated index fixture without any mutating git command.
    // The .env is tracked AND ignored: --cached must still include it.
    mkdirSync(join(dir,'.git','objects'),{recursive:true});
    mkdirSync(join(dir,'.git','refs'),{recursive:true});
    writeFileSync(join(dir,'.git','HEAD'),'ref: refs/heads/fixture\n');
    writeFileSync(join(dir,'.git','config'),'[core]\nrepositoryformatversion = 0\nbare = false\n');
    writeFileSync(join(dir,'.gitignore'),'.env\n');
    const header=Buffer.alloc(12);header.write('DIRC');header.writeUInt32BE(2,4);header.writeUInt32BE(1,8);
    const entry=Buffer.alloc(72);entry.writeUInt32BE(0o100644,24);entry.writeUInt16BE(4,60);entry.write('.env',62);
    const index=Buffer.concat([header,entry]);
    writeFileSync(join(dir,'.git','index'),Buffer.concat([index,createHash('sha1').update(index).digest()]));
    assert.deepEqual(scan(dir),['.env']);
    writeFileSync(join(dir,'.env'),'');
    writeFileSync(join(dir,'fixture.json'),vectors.webhooks[0].secret+'X');assert.deepEqual(scan(dir,inventory),['fixture.json']);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
