import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../src/config.ts';
import { Store } from '../src/store/index.ts';
import { createApp } from '../src/server.ts';
import { settings } from './helpers.ts';
import { samples, localURL } from '../cli/samples.ts';
import { checkRules, refreshMap } from '../cli/map.ts';
const root=process.cwd();
const nodeArgs=['--disable-warning=ExperimentalWarning','--experimental-strip-types','--import',resolve('test/network-guard.mjs')];
async function cli(args: string[], env: NodeJS.ProcessEnv, cwd=root, preload: string[]=[]) {
  const child=spawn(process.execPath,[...nodeArgs,...preload,'cli/starter.ts',...args],{cwd,env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
  const [code]=await once(child,'close');return {code,out,err};
}
function syntheticEnv() { const cfg=settings();return {ALTEGIO_APP_ID:'42',ALTEGIO_WEBHOOK_SECRET:'whsec_'+cfg.key.toString('base64'),ALTEGIO_TOKEN_MODE:'fake',ALTEGIO_LOCATION_ID:''}; }

test('R12: CLI working starter plus deliberately broken copies: key, frame, duplicate, order',async()=>{
  const env=syntheticEnv();
  const good=await cli(['check','--json'],env);assert.equal(good.code,0,good.out);assert.equal(JSON.parse(good.out).summary.failed,0);
  const variants=[
    {file:'src/signatures.ts',from:"'frame.' + raw.slice(0,at)",to:"'frame.' + canonical",id:'vectors.frame'},
    {file:'src/signatures.ts',from:"createHmac('sha256', key).update(`${id}.${timestamp}.`)",to:"createHmac('sha256', Buffer.from('wrong-key')).update(`${id}.${timestamp}.`)",id:'vectors.webhook.0'},
    {file:'src/store/index.ts',from:"if (existing) { this.#db.exec('COMMIT');",to:"if (existing) { this.#db.prepare(\"UPDATE inbox SET handler='pending' WHERE id=?\").run(id); this.#db.exec('COMMIT');",id:'samples.negative.duplicate'},
    {file:'src/state.ts',from:"D >= C ? 'deleted'",to:"D >= C && events.at(-1)?.type !== 'installation.created' ? 'deleted'",id:'samples.order.created-after-deleted'}
  ];
  for(const variant of variants) {
    const dir=mkdtempSync(join(root,'.check-broken-'));
    try {
      for(const path of ['src','cli','samples','test','AGENTS.md','package.json']) cpSync(join(root,path),join(dir,path),{recursive:true});
      const path=join(dir,variant.file),source=readFileSync(path,'utf8');assert.ok(source.includes(variant.from));writeFileSync(path,source.replace(variant.from,variant.to));
      const result=await cli(['check','--json'],env,dir);assert.equal(result.code,1,result.out+result.err);
      assert.ok(JSON.parse(result.out).checks.some((c:any)=>c.id===variant.id && c.status==='fail'),result.out);
    } finally {rmSync(dir,{recursive:true,force:true});}
  }
});
test('R13/R14: every sample through actual CLI and local HTTP server; effect checks',async()=>{
  const dir=mkdtempSync(join(root,'.check-cli-')),env={...syntheticEnv(),DATABASE_PATH:join(dir,'app.db')};
  const cfg=config(env),store=new Store(cfg.database),app=createApp(cfg,store,()=>{});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const url=`http://127.0.0.1:${(app.server.address() as {port:number}).port}/webhooks/altegio`;
  try {
    for(const name of samples()) {
      const result=await cli(['send-test-event',name,'--url',url,'--json'],env);
      assert.equal(result.code,0,result.out+result.err);assert.equal(JSON.parse(result.out).ok,true);
    }
  } finally {await app.drain();await new Promise<void>(r=>app.server.close(()=>r()));store.close();rmSync(dir,{recursive:true,force:true});}
});
test('configuration, CLI failures and probe without settings return safe nonzero JSON',async()=>{
  const env=syntheticEnv();
  const cases: [string[],NodeJS.ProcessEnv,number][]=[
    [['check','--json'],{...env,ALTEGIO_WEBHOOK_SECRET:''},3],
    [['check','--json'],{...env,ALTEGIO_WEBHOOK_SECRET:'ag_cs_'+'DO_NOT_ECHO'},3],
    [['check','--json'],{...env,ALTEGIO_APP_ID:'bad'},3],
    [['check','--only','unknown'],env,2],
    [['probe','90211'],{...env,ALTEGIO_TOKEN_MODE:'live',ALTEGIO_CLIENT_SECRET:'',ALTEGIO_CLIENT_ID:''},3],
    [['probe','90211'],env,3],
    [['send-test-event','missing','--no-expect'],env,2],
    [['send-test-event','installation.created','--url','http://example.com','--no-expect'],env,2],
    [['send-test-event','installation.created','--location','bad','--no-expect'],env,2],
    [['send-test-event','installation.created','--location','bad'],env,2],
    [['check','--json'],{...env,ALTEGIO_LINK_MAX_AGE_SECONDS:'-1'},3],
    [['check','--json'],{...env,ALTEGIO_ERP_ORIGINS:'http://insecure.com'},3],
    [['send-test-event','installation.created','--url','http://127.0.0.1:1/webhooks/altegio','--no-expect'],env,4]
  ];
  for(const [args,settings,code] of cases) {const result=await cli(args,settings);assert.equal(result.code,code,result.out);assert.equal(JSON.parse(result.out).ok,false);assert.ok(!result.out.includes('DO_NOT_ECHO'));assert.ok(!result.out.includes(env.ALTEGIO_WEBHOOK_SECRET));}
});
test('R16: map corruption, 404 failure, published mismatch and HTML refusal',async()=>{
  assert.throws(()=>checkRules('broken'),/edited by hand/);
  assert.throws(()=>checkRules(readFileSync('AGENTS.md','utf8').replace('<!-- altegio:capability-map:end -->','hand edit\n<!-- altegio:capability-map:end -->')),/edited by hand/);
  await assert.rejects(refreshMap(true,async()=>new Response('',{status:404})),/HTTP 404/);
  const map=checkRules()[3];
  const page='### Step 2. First\n'+map+'\n### Step 4. Next\n';
  assert.equal((await refreshMap(true,async()=>new Response(page))).status,'pass');
  await assert.rejects(refreshMap(true,async()=>new Response(page.replace('Step 4.','Step 5.'))),/Missing app paths/);
  await assert.rejects(refreshMap(true,async()=>new Response(page.replace('Step 4.','Updated\n### Step 4.'))),/differs from portal/);
  await assert.rejects(refreshMap(true,async()=>new Response('Published map\n')),/Missing app paths/);
  await assert.rejects(refreshMap(true,async()=>new Response('<html>error</html>')),/not a compact/);
});
test('loopback restriction and outbound socket guard',async()=>{
  for(const url of ['https://127.0.0.1','http://example.com','http://user:pass@localhost','http://localhost/?secret=foo']) assert.throws(()=>localURL(url));
  assert.equal(localURL('http://localhost:3000/a').hostname,'127.0.0.1');
  await assert.rejects(fetch('https://api.alteg.io'));
});

test('probe CLI with live settings but blocked network fails safely and nonzero',async()=>{
  const dir=mkdtempSync(join(root,'.check-probe-'));
  try {
    const env={...syntheticEnv(),DATABASE_PATH:join(dir,'app.db'),ALTEGIO_TOKEN_MODE:'live',ALTEGIO_CLIENT_ID:'synthetic-client',ALTEGIO_CLIENT_SECRET:'CLIENT_SECRET_CANARY'};
    const store=new Store(env.DATABASE_PATH);
    const e={type:'installation.created',created_at:'2026-11-20T09:00:00Z',data:{marketplace_app_id:42,location_id:90211}};
    store.receive('evt_probe',e,Buffer.from(JSON.stringify(e)));store.close();
    const result=await cli(['probe','90211'],env);
    assert.equal(result.code,1);assert.match(JSON.parse(result.out).error,/network failure/);assert.ok(!result.out.includes('CLIENT_SECRET_CANARY'));
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('reconcile CLI: fake mode says it compares nothing; live mode with blocked network fails safely; Location limit is reported',async()=>{
  const dir=mkdtempSync(join(root,'.check-reconcile-'));
  try {
    const env={...syntheticEnv(),DATABASE_PATH:join(dir,'app.db')};
    const fake=await cli(['reconcile'],env);
    assert.equal(fake.code,0,fake.out);assert.deepEqual(JSON.parse(fake.out),{command:'reconcile',schema_version:1,ok:true,exit_code:0,status:'skip',message:'Fake token mode: the platform is not read; nothing was compared.'});
    const store=new Store(env.DATABASE_PATH);
    const e={type:'installation.created',created_at:'2026-11-20T09:00:00Z',data:{marketplace_app_id:42,location_id:90211}};
    store.receive('evt_reconcile',e,Buffer.from(JSON.stringify(e)));store.close();
    const blocked=await cli(['reconcile'],{...env,ALTEGIO_TOKEN_MODE:'live',ALTEGIO_CLIENT_ID:'synthetic-client',ALTEGIO_CLIENT_SECRET:'CLIENT_SECRET_CANARY'});
    assert.equal(blocked.code,1);assert.match(JSON.parse(blocked.out).error,/network failure/);assert.ok(!blocked.out.includes('CLIENT_SECRET_CANARY'));
    const limited=await cli(['check','--json','--only','config'],{...env,ALTEGIO_LOCATION_ID:'90211'});
    assert.equal(limited.code,0,limited.out);assert.match(JSON.parse(limited.out).checks.find((c:any)=>c.id==='config.location').message,/Location 90211/);
    const invalid=await cli(['check','--json'],{...env,ALTEGIO_LOCATION_ID:'nope'});
    assert.equal(invalid.code,3);assert.equal(JSON.parse(invalid.out).ok,false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('N8: reconcile CLI reports an incomplete comparison with ok:false and exit 1 when a confirmation read fails',async()=>{
  const dir=mkdtempSync(join(root,'.check-incomplete-'));
  try {
    const env={...syntheticEnv(),DATABASE_PATH:join(dir,'app.db'),ALTEGIO_TOKEN_MODE:'live',ALTEGIO_CLIENT_ID:'synthetic-client',ALTEGIO_CLIENT_SECRET:'CLIENT_SECRET_CANARY'};
    const store=new Store(env.DATABASE_PATH);
    const e={type:'installation.created',created_at:'2026-11-20T09:00:00Z',data:{marketplace_app_id:42,location_id:90211}};
    store.receive('evt_incomplete',e,Buffer.from(JSON.stringify(e)));store.close();
    const routes={'/oauth/token':[200,{access_token:'synthetic-app-token',token_type:'Bearer',expires_in:3600}],'/api/v3/marketplace_apps/42/installations':[200,{object:'list',data:[],has_more:false,next_cursor:null}],'/api/v3/marketplace_apps/42/installations/90211':[503,{code:'dependency_unavailable'}]};
    const result=await cli(['reconcile'],{...env,FAKE_ALTEGIO:JSON.stringify(routes)},root,['--import',resolve('test/fake-altegio.mjs')]);
    assert.equal(result.code,1,result.out+result.err);
    assert.deepEqual(JSON.parse(result.out),{command:'reconcile',schema_version:1,ok:false,exit_code:1,status:'incomplete',compared:1,changed:0,failed:1,unmatched:0});
    assert.ok(!result.out.includes('synthetic-app-token') && !result.out.includes('CLIENT_SECRET_CANARY'));
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('live-mode sample state mismatch names the platform reading as the cause',async()=>{
  const dir=mkdtempSync(join(root,'.check-livesample-'));
  const env={...syntheticEnv(),DATABASE_PATH:join(dir,'app.db')};
  const cfg=config(env),store=new Store(cfg.database),app=createApp(cfg,store,()=>{},async()=>{},undefined,null);
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const url=`http://127.0.0.1:${(app.server.address() as {port:number}).port}/webhooks/altegio`;
  try {
    const e={type:'installation.created',created_at:'2026-11-20T09:11:00Z',data:{marketplace_app_id:42,location_id:90211}};
    store.receive('evt_live_created',e,Buffer.from(JSON.stringify(e)));
    assert.ok(store.observe(90211,store.revision(90211),{status:'deleted',id:null}));
    const live=await cli(['send-test-event','installation.paid','--url',url],{...env,ALTEGIO_TOKEN_MODE:'live',ALTEGIO_CLIENT_ID:'synthetic-client',ALTEGIO_CLIENT_SECRET:'synthetic-secret'});
    assert.equal(live.code,5,live.out);assert.match(JSON.parse(live.out).error,/platform reading.*fake mode.*--no-expect/);
  } finally {await app.drain();await new Promise<void>(r=>app.server.close(()=>r()));store.close();rmSync(dir,{recursive:true,force:true});}
});
