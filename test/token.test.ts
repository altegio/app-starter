import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store/index.ts';
import { tokenProvider, probe } from '../src/platform/token.ts';
import { settings, apply } from './helpers.ts';

test('R9: live request uses Basic only; cache, expiry and state gate',async()=>{
  const store=new Store(':memory:'); apply(store); let now=1000000,calls=0;
  const cfg={...settings(),mode:'live',clientId:'client',clientSecret:'synthetic-secret',scope:'clients:read'};
  const get=tokenProvider(cfg,store,async(url,init)=>{
    calls++;assert.equal(url,'https://api.alteg.io/oauth/token');assert.equal(init?.method,'POST');assert.equal(init?.redirect,'error');
    const body=init?.body as URLSearchParams; assert.equal(body.get('grant_type'),'client_credentials');assert.equal(body.get('location_id'),'1');assert.equal(body.get('resource'),'https://api.alteg.io/api/v3');assert.equal(body.has('client_id'),false);assert.equal(body.has('client_secret'),false);
    assert.equal((init!.headers as Record<string,string>).Authorization,'Basic '+Buffer.from('client:synthetic-secret').toString('base64'));
    return Response.json({access_token:'synthetic-token',token_type:'Bearer',expires_in:3600,scope:'clients:read'});
  },()=>now,null);
  try {
    const token=await get(1);assert.equal(token.expiresAt,now+3600000);await get(1);assert.equal(calls,1);
    now+=3540000;await get(1);assert.equal(calls,2);
    apply(store,'frozen',1,2);await assert.rejects(get(1),/not known active/);
    apply(store,'unfrozen',1,3);await get(1);assert.equal(calls,3);
    apply(store,'deleted',1,4);await assert.rejects(get(1),/not known active/);
    apply(store,'created',1,5);await get(1);assert.equal(calls,4);
    await assert.rejects(get(2),/not known active/);
  } finally {store.close();}
});
test('R9: fake behind same interface opens no network; errors never echo endpoint payload',async()=>{
  const store=new Store(':memory:');apply(store);
  try {
    assert.equal((await tokenProvider(settings(),store,async()=>{throw Error('must not fetch');})(1)).tokenType,'Bearer');
    for(const code of ['invalid_request','invalid_client','unauthorized_client','invalid_grant','invalid_scope','invalid_target','unsupported_grant_type','temporarily_unavailable']) {
      const get=tokenProvider({...settings(),mode:'live'},store,async()=>Response.json({error:code,error_description:'SECRET_CANARY'},{status:400}));
      await assert.rejects(get(1),(e: Error)=>e.message.includes(code) && !e.message.includes('SECRET_CANARY'));
    }
    await assert.rejects(tokenProvider({...settings(),mode:'live'},store,async()=>{throw Error('SECRET_CANARY');})(1),/network failure/);
    await assert.rejects(tokenProvider({...settings(),mode:'live'},store,async()=>Response.json({access_token:'secret'}))(1),/invalid response/);
  } finally {store.close();}
});
test('probe: exact path/page size, only status/scope/row count, HTTP/network failures',async()=>{
  const get=async()=>({accessToken:'SECRET_CANARY',tokenType:'Bearer' as const,scope:'clients:read',expiresAt:Date.now()+10000});
  const result=await probe(90211,get,async(url,init)=>{
    assert.equal(url,'https://api.alteg.io/api/v3/locations/90211/clients?limit=1');
    assert.equal((init!.headers as Record<string,string>).Authorization,'Bearer SECRET_CANARY');
    return Response.json({data:[{name:'PRIVATE_CLIENT'}]});
  });
  assert.deepEqual(result,{status:200,scope:'clients:read',rows:1});
  assert.deepEqual(await probe(1,get,async()=>new Response('PRIVATE_ERROR',{status:403})),{status:403,scope:'clients:read',rows:0});
  await assert.rejects(probe(1,get,async()=>{throw Error('SECRET_CANARY');}),/network failure/);
});

test('R9: token answer without scope is accepted and stored as empty string',async()=>{
  const store=new Store(':memory:');apply(store);
  const get=tokenProvider({...settings(),mode:'live',clientId:'client',clientSecret:'secret'},store,async()=>{
    return Response.json({access_token:'no-scope-token',token_type:'Bearer',expires_in:3600});
  },Date.now,null);
  try {
    const token=await get(1);assert.equal(token.accessToken,'no-scope-token');assert.equal(token.scope,'');
  } finally {store.close();}
});
test('R9: two active Locations cache tokens independently',async()=>{
  const store=new Store(':memory:');apply(store,'created',1);apply(store,'created',2);
  const calls=new Map<number,number>();
  const get=tokenProvider({...settings(),mode:'live',clientId:'client',clientSecret:'secret'},store,async(_url,init)=>{
    const id=Number((init?.body as URLSearchParams).get('location_id'));
    calls.set(id,(calls.get(id)||0)+1);
    return Response.json({access_token:`token-for-${id}`,token_type:'Bearer',expires_in:3600,scope:''});
  },Date.now,null);
  try {
    assert.equal((await get(1)).accessToken,'token-for-1');
    assert.equal((await get(2)).accessToken,'token-for-2');
    assert.equal((await get(1)).accessToken,'token-for-1');
    assert.equal((await get(2)).accessToken,'token-for-2');
    assert.equal(calls.get(1),1);assert.equal(calls.get(2),1);
  } finally {store.close();}
});
test('encoded Basic credentials, generation cache and post-exchange recheck',async()=>{
  const store=new Store(':memory:');apply(store);let calls=0,deleteDuringExchange=false;
  const get=tokenProvider({...settings(),mode:'live',clientId:'client: +',clientSecret:'secret:/&'},store,async(_url,init)=>{
    assert.equal((init!.headers as Record<string,string>).Authorization,'Basic '+Buffer.from('client%3A%20%2B:secret%3A%2F%26').toString('base64'));
    calls++;if(deleteDuringExchange) apply(store,'deleted',1,5);
    return Response.json({access_token:'token-'+calls,token_type:'Bearer',expires_in:3600,scope:''});
  },Date.now,null);
  try {
    assert.equal((await get(1)).accessToken,'token-1');
    apply(store,'deleted',1,2);apply(store,'created',1,3);
    assert.equal((await get(1)).accessToken,'token-2');assert.equal(calls,2);
    apply(store,'created',1,4);deleteDuringExchange=true;
    await assert.rejects(get(1),/installation_not_active/);
  } finally {store.close();}
});
