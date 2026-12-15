import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { Store, INSTALLED_AFTER_CREATION_TOLERANCE_MS } from '../src/store/index.ts';
import { createApp, HELD_BATCHES, HELD_RETRY_MS } from '../src/server.ts';
import { recoverOnStart, scheduleReconcile } from '../src/main.ts';
import { tokenProvider, applicationTokenProvider } from '../src/platform/token.ts';
import type { Token } from '../src/platform/token.ts';
import { getInstallation, listInstallations, installationClient } from '../src/platform/installations.ts';
import type { InstallationClient, Reading } from '../src/platform/installations.ts';
import { reconcile } from '../src/reconcile.ts';
import type { handleEvent } from '../src/app/handlers.ts';
import { selfCheck } from '../cli/check.ts';
import { settings, apply, running } from './helpers.ts';
const live = () => ({...settings(),mode:'live',clientId:'client',clientSecret:'synthetic-secret'});
const appToken = async () => ({kind:'application' as const,accessToken:'APP_TOKEN',tokenType:'Bearer' as const,expiresAt:Date.now()+3600000});
const item = (location: number, status = 'active', id = location*10) => ({id,object:'installation',marketplace_app_id:42,location_id:location,status,installed_at:'2026-11-20T09:12:00Z',scopes:[]});
const problem = (code: string) => Response.json({type:'https://developer.alteg.io/en/b2b-v3/problems',title:'Not found',status:404,instance:'urn:test',code},{status:404,headers:{'Content-Type':'application/problem+json'}});
function client(readings: Record<number, Reading | Error>, listed: ReturnType<typeof item>[] = []): InstallationClient & {reads: number[]; lists: number} {
  const c = {reads:[] as number[],lists:0,
    get:async(location: number)=>{ c.reads.push(location); const r=readings[location]; if(r instanceof Error) throw r; return r ?? {status:'deleted' as const,id:null}; },
    list:async()=>{ c.lists++; return listed.map(i=>({id:i.id,locationId:i.location_id,status:i.status as 'active',installedAt:Date.parse(i.installed_at)})); }};
  return c;
}

test('B4: application token has no Location, uses Basic only, is cached until 60 s before expiry; fake mode opens no network',async()=>{
  let now=1000000,calls=0;
  const get=applicationTokenProvider(live(),async(url,init)=>{
    calls++;assert.equal(url,'https://api.alteg.io/oauth/token');assert.equal(init?.method,'POST');assert.equal(init?.redirect,'error');
    const body=init?.body as URLSearchParams;assert.deepEqual([...body.keys()],['grant_type']);assert.equal(body.get('grant_type'),'client_credentials');
    assert.equal((init!.headers as Record<string,string>).Authorization,'Basic '+Buffer.from('client:synthetic-secret').toString('base64'));
    return Response.json({access_token:'synthetic-app-token',token_type:'Bearer',expires_in:3600});
  },()=>now);
  const token=await get();assert.equal(token.kind,'application');assert.equal(token.accessToken,'synthetic-app-token');await get();assert.equal(calls,1);
  now+=3540000;await get();assert.equal(calls,2);
  assert.equal((await applicationTokenProvider(settings(),async()=>{throw Error('must not fetch');})()).kind,'application');
  await assert.rejects(applicationTokenProvider(live(),async()=>Response.json({error:'invalid_client',error_description:'SECRET_CANARY'},{status:401}))(),(e: Error)=>e.message.includes('invalid_client') && !e.message.includes('SECRET_CANARY'));
  assert.equal(installationClient(settings()),null);
});
test('B4/B10: installation reads use the application token, exact paths, every page, and refuse a Location token',async()=>{
  const seen: string[]=[];
  const reading=await getInstallation(42,90211,appToken,async(url,init)=>{
    seen.push(url);assert.equal((init!.headers as Record<string,string>).Authorization,'Bearer APP_TOKEN');assert.equal(init?.redirect,'error');
    return Response.json(item(90211,'frozen',9001));
  });
  assert.deepEqual(reading,{status:'frozen',id:9001,installedAt:Date.parse('2026-11-20T09:12:00Z')});assert.deepEqual(seen,['https://api.alteg.io/api/v3/marketplace_apps/42/installations/90211']);
  assert.deepEqual(await getInstallation(42,1,appToken,async()=>problem('installation_not_found')),{status:'deleted',id:null,installedAt:null});
  await assert.rejects(getInstallation(42,1,appToken,async()=>Response.json({...item(1),installed_at:'not a date'})),/invalid response/);
  await assert.rejects(getInstallation(42,1,appToken,async()=>problem('resource_not_found')),/resource_not_found/);
  await assert.rejects(getInstallation(42,1,appToken,async()=>Response.json({detail:'PRIVATE'},{status:503})),(e: Error)=>/HTTP 503/.test(e.message) && !e.message.includes('PRIVATE'));
  await assert.rejects(getInstallation(42,1,appToken,async()=>Response.json(item(2))),/invalid response/);
  await assert.rejects(getInstallation(42,1,appToken,async()=>Response.json({...item(1),marketplace_app_id:7})),/invalid response/);
  await assert.rejects(getInstallation(42,1,appToken,async()=>{throw Error('SECRET_CANARY');}),/network failure/);
  const locationToken=async()=>({accessToken:'LOCATION_TOKEN',tokenType:'Bearer' as const,scope:'',expiresAt:Date.now()+10000}) as Token;
  // @ts-expect-error A Location token is not accepted by installation routes.
  await assert.rejects(getInstallation(42,1,locationToken,async()=>{throw Error('must not call');}),/application token/);
  const pages: string[]=[];
  const all=await listInstallations(42,appToken,async url=>{
    pages.push(url);
    return url.includes('cursor=') ? Response.json({object:'list',data:[item(3,'pending')],has_more:false,next_cursor:null}) : Response.json({object:'list',data:[item(1),item(2,'frozen')],has_more:true,next_cursor:'c/1+'});
  });
  assert.deepEqual(pages,['https://api.alteg.io/api/v3/marketplace_apps/42/installations?limit=100','https://api.alteg.io/api/v3/marketplace_apps/42/installations?limit=100&cursor=c%2F1%2B']);
  assert.deepEqual(all.map(x=>[x.locationId,x.status]),[[1,'active'],[2,'frozen'],[3,'pending']]);
  await assert.rejects(listInstallations(42,appToken,async()=>Response.json({object:'list',data:[],has_more:true,next_cursor:null})),/invalid response/);
  let served=0;
  await assert.rejects(listInstallations(42,appToken,async url=>{served++;return Response.json({object:'list',data:[],has_more:true,next_cursor:url.includes('cursor=a') ? 'b' : url.includes('cursor=b') ? 'a' : 'a'});}),/repeated a cursor/);
  assert.equal(served,3);
  let page=0;
  const long=await listInstallations(42,appToken,async()=>{page++;return Response.json({object:'list',data:[item(page)],has_more:page<1205,next_cursor:page<1205?`p${page}`:null});});
  assert.equal(long.length,1205);
});
test('B4: deferred stage applies the platform state before the handler; a failed read keeps event state unconfirmed',async()=>{
  const store=new Store(':memory:'),logs: object[]=[],platform=client({1:{status:'frozen',id:10},2:new Error('down')});
  const outcomes: string[]=[];
  const app=createApp(settings(),store,row=>logs.push(row),async context=>{
    const id=context.event.data.location_id,data=context.location();
    try {data.put('k','v');outcomes.push(`${id}:wrote`);} catch(e) {outcomes.push(`${id}:${(e as Error).message}`);}
  },undefined,platform);
  try {
    apply(store,'created',1);apply(store,'created',2);apply(store,'frozen',3);
    await app.drain();
    assert.deepEqual(outcomes.sort(),['1:location_frozen','2:wrote']);
    assert.deepEqual(platform.reads.sort(),[1,2]);
    assert.equal(store.state(1).state,'frozen');assert.equal(store.state(1).confirmed,true);
    assert.equal(store.state(2).state,'active');assert.equal(store.state(2).confirmed,false);
    assert.equal(store.state(3).state,'unknown');assert.throws(()=>store.forLocation(3),/location_state_unknown/);
    assert.ok(logs.some((x:any)=>x.msg==='installation.check_failed' && x.locationId===2));
    apply(store,'unfrozen',1,2);assert.equal(store.state(1).state,'active');assert.equal(store.state(1).confirmed,false);
    apply(store,'created',4);apply(store,'deleted',4,1);
    assert.equal(store.state(4).uncertain,true);
    assert.ok(store.observe(4,store.revision(4),{status:'active',id:40}));assert.equal(store.state(4).state,'deleted');
    const stale=store.revision(1);apply(store,'frozen',1,3);
    assert.equal(store.observe(1,stale,{status:'active',id:10}),false);assert.equal(store.state(1).state,'frozen');
  } finally {store.close();}
});
test('B4: a platform reading resolves a tie, closes pending, detects a replaced installation and never reopens deleted',()=>{
  const store=new Store(':memory:');
  try {
    apply(store,'created',1);apply(store,'frozen',1,2);apply(store,'unfrozen',1,2);assert.equal(store.state(1).uncertain,true);
    store.observe(1,store.revision(1),{status:'active',id:10});assert.deepEqual(store.state(1),{state:'active',generation:Date.parse('2026-11-20T09:12:01Z'),uncertain:false,paidAt:0,confirmed:true});
    store.forLocation(1).put('k','v');
    store.observe(1,store.revision(1),{status:'pending',id:10});assert.throws(()=>store.forLocation(1),/location_state_unknown/);
    store.observe(1,store.revision(1),{status:'active',id:11});assert.equal(store.state(1).state,'deleted');assert.throws(()=>store.forLocation(1),/location_deleted/);
    store.observe(1,store.revision(1),{status:'active',id:10});assert.equal(store.state(1).state,'deleted');
    apply(store,'created',2);store.observe(2,store.revision(2),{status:'deleted',id:null});
    store.observe(2,store.revision(2),{status:'active',id:20});assert.equal(store.state(2).state,'deleted');
    apply(store,'created',2,5);assert.equal(store.state(2).state,'active');assert.equal(store.state(2).confirmed,false);
    assert.equal(store.observe(9,store.revision(9),{status:'active',id:90}),false);assert.equal(store.state(9).state,'unknown');
  } finally {store.close();}
});
test('B4: daily comparison closes lost deletions, follows the list, counts unknown Locations and does nothing in fake mode',async()=>{
  const store=new Store(':memory:');
  try {
    for(const l of [1,2,3,4]) apply(store,'created',l);
    apply(store,'frozen',2,2);apply(store,'deleted',4,2);apply(store,'frozen',5);
    const platform=client({3:{status:'deleted',id:null}},[item(1,'frozen'),item(2,'active'),item(4,'active'),item(5,'active'),item(6,'active')]);
    const result=await reconcile(live(),store,platform);
    assert.deepEqual(result,{status:'pass',compared:3,changed:3,failed:0,unmatched:3});
    assert.equal(platform.lists,1);assert.deepEqual(platform.reads,[3]);
    assert.deepEqual([1,2,3,4,5].map(l=>store.state(l).state),['frozen','active','deleted','deleted','unknown']);
    assert.deepEqual(await reconcile(settings(),store,null),{status:'skip',message:'Fake token mode: the platform is not read; nothing was compared.'});
    await assert.rejects(reconcile(live(),store,{get:async()=>{throw Error();},list:async()=>{throw new Error('SECRET_CANARY');}}));
    const logs: object[]=[];
    const timer=scheduleReconcile(async()=>({status:'skip'}),row=>logs.push(row),1000);
    try {assert.equal(timer.hasRef(),false);await new Promise(r=>setImmediate(r));assert.deepEqual(logs.map((x:any)=>[x.msg,x.status]),[['reconcile.done','skip']]);} finally {clearInterval(timer);}
    const failing=scheduleReconcile(async()=>{throw Error('SECRET_CANARY');},row=>logs.push(row),1000);
    try {await new Promise(r=>setImmediate(r));assert.equal((logs.at(-1) as any).msg,'reconcile.failed');assert.ok(!JSON.stringify(logs).includes('SECRET_CANARY'));} finally {clearInterval(failing);}
  } finally {store.close();}
});
test('B5: an old event retried after removal and reinstall gets neither the new data nor its token',async()=>{
  const store=new Store(':memory:'),logs: object[]=[];let tokens=0,fail=true;
  const runs: string[]=[];let captured: Parameters<typeof handleEvent>[0] | undefined;
  const app=createApp(settings(),store,row=>logs.push(row),async context=>{
    runs.push(context.webhookId);
    if(context.webhookId==='old') {captured=context;context.location().put('k','old');if(fail) throw Error('first run fails');}
  },async()=>{tokens++;return {accessToken:'synthetic',tokenType:'Bearer',scope:'',expiresAt:Date.now()+3600000};});
  try {
    apply(store,'created',1,1,'old');await app.drain();assert.equal(store.pending().length,1);
    apply(store,'deleted',1,2,'removed');apply(store,'created',1,3,'reinstalled');
    store.forLocation(1).put('k','new');
    await assert.rejects(()=>Promise.resolve().then(()=>captured!.location().get('k')),/installation_replaced/);
    await assert.rejects(()=>Promise.resolve().then(()=>captured!.location().put('k','overwritten')),/installation_replaced/);
    await assert.rejects(captured!.getLocationToken(),/installation_replaced/);
    fail=false;await recoverOnStart(app,()=>{});
    assert.deepEqual(runs,['old','reinstalled']);
    assert.equal(store.pending().length,0);assert.equal(tokens,0);
    assert.equal(store.forLocation(1).get('k'),'new');
    assert.ok(logs.some((x:any)=>x.msg==='handler.skipped' && x.outcome==='earlier_installation'));
  } finally {store.close();}
});
test('B9: ALTEGIO_LOCATION_ID saves and acknowledges every event but runs work, tokens and checks only for that Location',async()=>{
  const env={ALTEGIO_APP_ID:'42',ALTEGIO_WEBHOOK_SECRET:'whsec_'+settings().key.toString('base64')};
  assert.equal(config(env).locationId,null);assert.equal(config({...env,ALTEGIO_LOCATION_ID:'2'}).locationId,2);
  for(const bad of ['0','x','1.5']) assert.throws(()=>config({...env,ALTEGIO_LOCATION_ID:bad}),/ALTEGIO_LOCATION_ID/);
  const calls: number[]=[];const r=await running(async context=>{calls.push(context.event.data.location_id);});
  try {
    r.cfg.locationId=2;
    const one=await r.send({type:'installation.created',created_at:'2026-11-20T09:12:01Z',data:{marketplace_app_id:42,location_id:1}},{id:'evt_one'});
    const two=await r.send({type:'installation.created',created_at:'2026-11-20T09:12:01Z',data:{marketplace_app_id:42,location_id:2}},{id:'evt_two'});
    assert.deepEqual([one.status,two.status],[200,200]);await r.app.drain();
    assert.deepEqual(calls,[2]);assert.equal(r.store.state(1).state,'active');assert.deepEqual(r.store.pending().map(x=>x.id),['evt_one']);
    const startup: object[]=[];await recoverOnStart(r.app,row=>startup.push(row),2);
    assert.deepEqual(startup,[{msg:'server.started'},{msg:'server.location_restricted',locationId:2,outcome:'other_locations_wait'}]);
    assert.deepEqual(calls,[2]);
    r.cfg.locationId=null;await r.app.drain();assert.deepEqual(calls,[2,1]);
  } finally {await r.close();}
  const store=new Store(':memory:');apply(store,'created',1);apply(store,'created',2);
  try {
    const get=tokenProvider({...settings(),locationId:2},store);
    await assert.rejects(get(1),/ALTEGIO_LOCATION_ID/);assert.equal((await get(2)).tokenType,'Bearer');
    const platform=client({2:{status:'frozen',id:20}},[item(1,'frozen')]);
    assert.deepEqual(await reconcile({...live(),locationId:2},store,platform),{status:'pass',compared:1,changed:1,failed:0,unmatched:0});
    assert.equal(platform.lists,0);assert.deepEqual(platform.reads,[2]);assert.equal(store.state(1).state,'active');assert.equal(store.state(2).state,'frozen');
  } finally {store.close();}
  const checks=await selfCheck({...settings(),locationId:2});
  assert.deepEqual(checks.filter(c=>c.status==='fail'),[]);
  assert.match(checks.find(c=>c.id==='config.location')!.message,/Location 2/);
});
const G=Date.parse('2026-11-20T09:12:01Z');
test('N1: an installation made after the generation\'s creation event is not bound; the setup-page case still binds',()=>{
  const store=new Store(':memory:');
  try {
    apply(store,'created',1);
    assert.ok(store.observe(1,store.revision(1),{status:'active',id:20,installedAt:G+60000}));
    assert.equal(store.state(1).state,'deleted');assert.equal(store.installationId(1),null);assert.throws(()=>store.forLocation(1),/location_deleted/);
    assert.ok(store.observe(1,store.revision(1),{status:'active',id:20,installedAt:G+60000}));assert.equal(store.state(1).state,'deleted');
    apply(store,'created',1,9);assert.equal(store.state(1).state,'active');
    apply(store,'created',2);
    assert.ok(store.observe(2,store.revision(2),{status:'active',id:30,installedAt:G-3600000}));
    assert.equal(store.state(2).state,'active');assert.equal(store.installationId(2),30);
    apply(store,'created',3);
    assert.ok(store.observe(3,store.revision(3),{status:'active',id:40,installedAt:G+500}));assert.equal(store.state(3).state,'active');
  } finally {store.close();}
});
test('N2: a live Location token is returned only when the installation read after the exchange is the bound one',async()=>{
  const store=new Store(':memory:');let exchanges=0;
  const transport=async()=>{exchanges++;return Response.json({access_token:'token-'+exchanges,token_type:'Bearer',expires_in:3600,scope:''});};
  let reading: Reading | Error={status:'active',id:10,installedAt:G-1000};
  const platform={get:async()=>{if(reading instanceof Error) throw reading;return reading;},list:async()=>[]};
  try {
    apply(store,'created',1);store.observe(1,store.revision(1),{status:'active',id:10,installedAt:G-1000});
    const get=tokenProvider(live(),store,transport,Date.now,platform);
    reading=new Error('down');
    await assert.rejects(get(1),/installation_replaced|could not be confirmed/);
    reading={status:'active',id:10,installedAt:G-1000};
    assert.equal((await get(1)).accessToken,'token-2');assert.equal(exchanges,2);
    assert.equal((await get(1)).accessToken,'token-2');assert.equal(exchanges,2);
    apply(store,'created',2);store.observe(2,store.revision(2),{status:'active',id:20,installedAt:G-1000});
    reading={status:'active',id:21,installedAt:G-1000};
    await assert.rejects(get(2),/could not be confirmed/);
    await assert.rejects(get(2),/not known active/);assert.equal(exchanges,3);
    apply(store,'created',3);reading={status:'active',id:31,installedAt:G-1000};
    assert.equal((await get(3)).accessToken,'token-4');assert.equal(store.installationId(3),31);
  } finally {store.close();}
});
test('N3: a confirmed deletion holds for the generation whatever earlier events arrive; a new creation clears it',()=>{
  const store=new Store(':memory:');
  try {
    apply(store,'created',1);
    store.observe(1,store.revision(1),{status:'deleted',id:null,installedAt:null});assert.equal(store.state(1).state,'deleted');
    apply(store,'paid',1,0);assert.equal(store.state(1).state,'deleted');assert.throws(()=>store.forLocation(1),/location_deleted/);
    apply(store,'unfrozen',1,0);assert.equal(store.state(1).state,'deleted');
    apply(store,'created',1,5);assert.equal(store.state(1).state,'active');
  } finally {store.close();}
});
test('N4: a reading superseded by a newer event is taken again; twice superseded leaves the handler pending; generation rechecked after the read',async()=>{
  const store=new Store(':memory:'),logs: object[]=[],outcomes: string[]=[];let calls=0;
  const platform={list:async()=>[],get:async(location: number)=>{
    calls++;
    if(location===1 && calls===1) apply(store,'paid',1,2,'paid-during-read');
    if(location===2 && calls<=2) apply(store,'paid',2,2+calls,`paid-${calls}`);
    if(location===3) {apply(store,'deleted',3,2,'gone');apply(store,'created',3,3,'again');}
    return {status:'frozen' as const,id:location*10,installedAt:G-1000};
  }};
  const app=createApp(settings(),store,row=>logs.push(row),async context=>{
    const data=context.location();
    try {data.put('k','v');outcomes.push(`${context.webhookId}:wrote`);} catch(e) {outcomes.push(`${context.webhookId}:${(e as Error).message}`);}
  },undefined,platform);
  try {
    apply(store,'created',1);await app.drain();
    assert.deepEqual(outcomes.sort(),['created-1-1:location_frozen','paid-during-read:location_frozen']);assert.equal(calls,2);
    outcomes.length=0;calls=0;apply(store,'created',2);await app.drain();
    assert.ok(logs.some((x:any)=>x.msg==='handler.held' && x.locationId===2));
    assert.ok(outcomes.includes('created-2-1:location_frozen'));assert.equal(store.pending().length,0);
    outcomes.length=0;calls=0;apply(store,'created',3);await app.drain();
    assert.ok(!outcomes.some(x=>x.startsWith('created-3-1')));assert.ok(!store.pending().some(x=>x.id==='created-3-1'));
    assert.ok(logs.some((x:any)=>x.msg==='handler.skipped' && x.locationId===3));
  } finally {store.close();}
});
test('N6: a reading that started before the latest saved one is rejected, also from another process',()=>{
  const dir=mkdtempSync(join(process.cwd(),'.check-order-'));
  try {
    const a=new Store(join(dir,'app.db')),b=new Store(join(dir,'app.db'));
    apply(a,'created',1);
    assert.ok(a.observe(1,a.revision(1,2000),{status:'frozen',id:10,installedAt:G-1000}));
    assert.equal(b.observe(1,b.revision(1,1500),{status:'active',id:10,installedAt:G-1000}),false);
    assert.equal(a.state(1).state,'frozen');
    assert.ok(b.observe(1,b.revision(1,2500),{status:'active',id:10,installedAt:G-1000}));assert.equal(a.state(1).state,'active');
    a.close();b.close();
    const old=new DatabaseSync(join(dir,'old.db'));old.exec('CREATE TABLE platform (location INTEGER PRIMARY KEY, generation INTEGER, events INTEGER, status TEXT, installation INTEGER)');old.close();
    const upgraded=new Store(join(dir,'old.db'));apply(upgraded,'created',1);
    assert.ok(upgraded.observe(1,upgraded.revision(1,2000),{status:'frozen',id:10,installedAt:G-1000}));
    assert.equal(upgraded.observe(1,upgraded.revision(1,1000),{status:'active',id:10,installedAt:G-1000}),false);upgraded.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('N8: a failed confirmation read makes the comparison incomplete; the scheduled run logs it as a warning',async()=>{
  const store=new Store(':memory:');
  try {
    apply(store,'created',1);
    const result=await reconcile(live(),store,client({1:new Error('down')},[]));
    assert.deepEqual(result,{status:'incomplete',compared:1,changed:0,failed:1,unmatched:0});
    const logs: object[]=[];const timer=scheduleReconcile(async()=>result,row=>logs.push(row),1000);
    try {await new Promise(r=>setImmediate(r));assert.equal((logs[0] as any).level,'warn');assert.equal((logs[0] as any).status,'incomplete');} finally {clearInterval(timer);}
  } finally {store.close();}
});
test('N1: installed_at counts as later than the creation event only beyond the clock tolerance',()=>{
  const store=new Store(':memory:');
  try {
    assert.equal(INSTALLED_AFTER_CREATION_TOLERANCE_MS,5000);
    apply(store,'created',1);apply(store,'created',2);
    assert.ok(store.observe(1,store.revision(1),{status:'active',id:10,installedAt:G+5000}));
    assert.equal(store.state(1).state,'active');assert.equal(store.installationId(1),10);
    assert.ok(store.observe(2,store.revision(2),{status:'active',id:20,installedAt:G+5001}));
    assert.equal(store.state(2).state,'deleted');assert.equal(store.installationId(2),null);
  } finally {store.close();}
});
test('N4: an event saved while a handler awaits makes the next handler of that Location wait for a new reading',async()=>{
  const store=new Store(':memory:'),outcomes: string[]=[];let reads=0;
  const platform={list:async()=>[],get:async()=>{reads++;return {status:'frozen' as const,id:10,installedAt:G-1000};}};
  const app=createApp(settings(),store,()=>{},async context=>{
    if(context.webhookId==='created-1-1') {apply(store,'paid',1,2,'late-paid');outcomes.push(`reads-before-next:${reads}`);return;}
    try {context.location().put('k','v');outcomes.push(`${context.webhookId}:wrote`);} catch(e) {outcomes.push(`${context.webhookId}:${(e as Error).message}`);}
  },undefined,platform);
  try {
    apply(store,'created',1);apply(store,'paid',1,3,'second');
    await app.drain();
    assert.deepEqual(outcomes,['reads-before-next:1','second:location_frozen','late-paid:location_frozen']);
    assert.equal(reads,2);
  } finally {store.close();}
});
test('N6: the confirmation read for a Location missing from the list uses a revision taken right before it',async()=>{
  const store=new Store(':memory:');
  try {
    apply(store,'created',1);
    const platform={
      list:async()=>{await new Promise(r=>setTimeout(r,5));store.observe(1,store.revision(1),{status:'active',id:10,installedAt:G-1000});return [];},
      get:async()=>({status:'deleted' as const,id:null,installedAt:null}),
    };
    assert.deepEqual(await reconcile(live(),store,platform),{status:'pass',compared:1,changed:1,failed:0,unmatched:0});
    assert.equal(store.state(1).state,'deleted');
  } finally {store.close();}
});
test('N11: a held handler is taken again in the same drain, then by a later drain that does not keep the process alive',async()=>{
  const store=new Store(':memory:'),ran: string[]=[];let supersede=2,n=0;
  const platform={list:async()=>[],get:async()=>{
    if(supersede-->0 || supersede<-1000) {n++;apply(store,'paid',1,2,`bump-${n}`);store.done(`bump-${n}`);}
    return {status:'active' as const,id:10,installedAt:G-1000};
  }};
  const app=createApp(settings(),store,()=>{},async context=>{ran.push(context.webhookId);},undefined,platform);
  try {
    apply(store,'created',1);await app.drain();
    assert.deepEqual(ran,['created-1-1']);
    supersede=-2000;
    const timers=()=>process.getActiveResourcesInfo().filter(x=>x==='Timeout').length,before=timers();
    apply(store,'created',1,4,'next');await app.drain();
    assert.ok(!ran.includes('next'));assert.ok(store.pending().some(x=>x.id==='next'));assert.equal(n-2,HELD_BATCHES*2);
    assert.equal(timers(),before);
    supersede=0;await new Promise(r=>setTimeout(r,HELD_RETRY_MS+300));
    assert.ok(ran.includes('next'));assert.equal(store.pending().length,0);
  } finally {store.close();}
});
