import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { framePage } from '../src/frame-page.ts';
import { createApp } from '../src/server.ts';
import { Store } from '../src/store/index.ts';
import { sign } from '../src/signatures.ts';
import { settings, apply } from './helpers.ts';

function verifyPage(html: string, csp: string, origins: string[]) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length,1);
  const script = scripts[0][1];
  assert.equal(csp,`frame-ancestors ${origins.join(' ')}; default-src 'none'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; base-uri 'none'; form-action 'none'`);
  const calls: unknown[] = [];
  let load: (()=>void)|undefined, queued: (()=>void)|undefined;
  runInNewContext(script,{window:{addEventListener:(event:string,fn:()=>void)=>{assert.equal(event,'load');load=fn;},parent:{postMessage:(message:unknown,origin:string)=>calls.push([message,origin])}},setTimeout:(fn:()=>void)=>{queued=fn;}});
  assert.deepEqual(calls,[]);load!();assert.deepEqual(calls,[]);queued!();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),origins.map(origin=>[{type:'iframe_ready',payload:null},origin]));
  assert.ok(!script.includes('*'));
}

test('frame HTML escapes text and permits exactly its ready script',()=>{
  const origins=['https://erp.example','https://other.example'];
  const page=framePage(`<script>alert("x")</script>&'`,origins);
  assert.ok(page.html.includes('<pre>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</pre>'));
  verifyPage(page.html,page.csp,origins);
});

test('frame ready reaches a late listener and stops retrying after five seconds',()=>{
  const origins=['https://erp.example','https://other.example'];
  const {html}=framePage('Ready',origins);
  const script=html.match(/<script>([\s\S]*?)<\/script>/)![1];
  const timers: {fn:()=>void,at:number}[]=[];
  const sent: {message:unknown,origin:string,at:number}[]=[];
  const received: unknown[]=[];
  let now=0,load: (()=>void)|undefined,listener: ((message:unknown)=>void)|undefined;
  runInNewContext(script,{
    window:{
      addEventListener:(event:string,fn:()=>void,options:{once:boolean})=>{
        assert.equal(event,'load');assert.equal(options.once,true);load=fn;
      },
      parent:{postMessage:(message:unknown,origin:string)=>{
        sent.push({message,origin,at:now});
        if(origin===origins[0]) listener?.(message);
      }},
    },
    setTimeout:(fn:()=>void,delay:number)=>{timers.push({fn,at:now+delay});},
  });
  assert.equal(timers.length,0);assert.equal(sent.length,0);
  load!();assert.equal(sent.length,0);
  assert.equal(timers.length,1);assert.equal(timers[0].at,0);
  timers.shift()!.fn();
  assert.equal(sent.length,2);assert.equal(received.length,0);
  // The ERP subscribes only after the initial ready message has been lost.
  listener=message=>{received.push(message);listener=undefined;};
  while(timers.length) {
    assert.ok(sent.length<42,'retries must be bounded');
    const timer=timers.shift()!;
    assert.equal(timer.at-now,250);now=timer.at;timer.fn();
  }
  assert.equal(now,5000);
  assert.deepEqual(JSON.parse(JSON.stringify(received)),[{type:'iframe_ready',payload:null}]);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)),Array.from({length:21},(_,i)=>
    origins.map(origin=>({message:{type:'iframe_ready',payload:null},origin,at:i*250}))).flat());
});

test('accepted and refused client frames return HTML, ready messages and security headers without Location data',()=>{
  const cfg=settings();cfg.erpOrigins=['https://erp.example','https://other.example'];
  const store=new Store(':memory:'),app=createApp(cfg,store,()=>{});
  try {
    apply(store);store.forLocation(1).put('private','PRIVATE_CANARY');
    const ts=Math.floor(Date.now()/1000);
    for(const accepted of [true,false]) {
      const raw=`location_id=1&user_id=2&timestamp=${ts}&entity_type=client&entity_id=7&tab=PRIVATE_CANARY`;
      const signature=accepted?sign(cfg.key,'frame.'+raw):'bad';
      const headers: Record<string,string>={};let status=0,html='';
      app.server.emit('request',{method:'GET',url:`/frames/client?${raw}&signature=${signature}`},{setHeader:(key:string,value:string)=>headers[key]=value,writeHead:(code:number,values:Record<string,string>)=>{status=code;Object.assign(headers,values);},end:(body:string)=>html=body});
      assert.equal(status,accepted?200:401);
      assert.equal(headers['Content-Type'],'text/html; charset=utf-8');
      assert.ok(html.includes(accepted?'<pre>Location 1: active</pre>':'<pre>invalid_signature</pre>'));
      assert.ok(!html.includes('PRIVATE_CANARY'));
      for(const [key,value] of [['Cache-Control','no-store'],['X-Content-Type-Options','nosniff'],['Referrer-Policy','no-referrer']]) assert.equal(headers[key],value);
      verifyPage(html,headers['Content-Security-Policy'],cfg.erpOrigins);
    }
  } finally {store.close();}
});

test('symlinked scanner executes and rejects a planted synthetic secret; main executes too',()=>{
  const dir=mkdtempSync(join(tmpdir(),'round3-entry-'));
  try {
    const init=spawnSync('git',['init','--quiet',dir],{encoding:'utf8'});
    assert.equal(init.status,0,init.stderr);
    symlinkSync(join(process.cwd(),'cli/scan.mjs'),join(dir,'scan.mjs'));
    writeFileSync(join(dir,'synthetic.txt'),'whsec_'+'A'.repeat(32));
    const scan=spawnSync(process.execPath,[join(dir,'scan.mjs')],{cwd:dir,encoding:'utf8'});
    assert.equal(scan.status,1);assert.match(scan.stderr,/Secret scan failed in:/);assert.ok(scan.stderr.includes('synthetic.txt'));
    symlinkSync(join(process.cwd(),'src/main.ts'),join(dir,'main.ts'));
    const main=spawnSync(process.execPath,['--experimental-strip-types',join(dir,'main.ts')],{cwd:dir,encoding:'utf8',env:{...process.env,ALTEGIO_WEBHOOK_SECRET:''}});
    assert.equal(main.status,1);assert.match(main.stderr,/ALTEGIO_WEBHOOK_SECRET is not set/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
