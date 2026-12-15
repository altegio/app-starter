import { parseArgs } from 'node:util';
import { config, positiveId } from '../src/config.ts';
import { Store } from '../src/store/index.ts';
import { tokenProvider, probe } from '../src/platform/token.ts';
import { installationClient } from '../src/platform/installations.ts';
import { reconcile, skipped } from '../src/reconcile.ts';
import { SafeError, safeError } from '../src/errors.ts';
import { selfCheck } from './check.ts';
import { sendSample, samples, sampleEvent } from './samples.ts';
import { refreshMap } from './map.ts';
let command=process.argv[2] || 'help';
try {
  const {values,positionals}=parseArgs({args:process.argv.slice(3),allowPositionals:true,options:{json:{type:'boolean'},only:{type:'string'},location:{type:'string'},url:{type:'string'},'no-expect':{type:'boolean'},list:{type:'boolean'},check:{type:'boolean'},help:{type:'boolean'},verbose:{type:'boolean'}}});
  if (command==='--version') console.log('0.1.0');
  else if (command==='help' || command==='--help' || values.help) console.log('npm run starter -- check [--json] [--only config|vectors|samples|rules]\nnpm run send-test-event -- <sample> [--location <id>] [--url <loopback URL>] [--json] [--no-expect]\nnpm run send-test-event -- --list\nnpm run probe -- <location-id>\nnpm run starter -- reconcile\nnpm run refresh-map -- [--check]');
  else if (command==='refresh-map') console.log(JSON.stringify(await refreshMap(!!values.check)));
  else if (['send-event','send-test-event'].includes(command) && values.list) console.log(JSON.stringify(samples()));
  else if (command==='check') {
    if (values.only && !['config','vectors','samples','rules'].includes(values.only)) throw new SafeError('usage','--only must be config, vectors, samples or rules.',2);
    const checks=await selfCheck(config(),values.only), failed=checks.filter(c=>c.status==='fail').length;
    const result={command,schema_version:1,ok:!failed,exit_code:failed?1:0,checks,summary:{passed:checks.filter(c=>c.status==='pass').length,failed,skipped:checks.filter(c=>c.status==='skip').length}};
    process.exitCode=result.exit_code;
    console.log(values.json?JSON.stringify(result):checks.map(c=>`${c.status.toUpperCase()} ${c.id}: ${c.message}`).join('\n')+`\n${result.summary.passed} passed, ${failed} failed, ${result.summary.skipped} skipped`);
  } else if (['send-event','send-test-event'].includes(command)) {
    const settings=config(), location=Number(values.location || 90211);
    if (values.location !== undefined && !positiveId(location)) throw new SafeError('usage','--location must be a positive integer.',2);
    if (positionals.length!==1) throw new SafeError('usage','Specify one sample; use --list.',2);
    // Same local database as the server. No diagnostic data endpoint is exposed.
    let store: Store|undefined;
    try {
      if (!values['no-expect']) store=new Store(settings.database);
      const before=store?.stats(location);
      const expectedState=store ? (positionals[0].startsWith('negative.') && positionals[0]!=='negative.duplicate' ? store.state(location) : store.preview(sampleEvent(positionals[0],settings.appId,location))) : undefined;
      const result=await sendSample(settings,positionals[0],location,values.url || `http://${settings.host.includes(':')?'['+settings.host+']':settings.host}:${settings.port}/webhooks/altegio`,!values['no-expect']);
      const after=store?.stats(location);
      if (store && expectedState && JSON.stringify(store.state(location))!==JSON.stringify(expectedState)) throw new SafeError('state_mismatch',settings.mode==='live'?'Delivered, but in live mode the platform reading decides the Location state, not the sample alone. Samples are meant for fake mode; in live mode use --no-expect.':'Delivered but Location state differs from expected event facts.',5);
      if (before && after && after.effects-before.effects!==result.expectedEffects) throw new SafeError('effect_mismatch','Delivered but durable effect count differs. Check DATABASE_PATH matches the running starter.',5);
      if (before && after && result.expectedEffects===0 && JSON.stringify(before)!==JSON.stringify(after)) throw new SafeError('state_mismatch','Rejected event changed installation state.',5);
      console.log(JSON.stringify({command,schema_version:1,ok:true,exit_code:0,...result,effect:after}));
    } finally {store?.close();}
  } else if (command==='probe') {
    const location=Number(positionals[0] || values.location);
    if (!positiveId(location)) throw new SafeError('usage','probe requires a positive Location id.',2);
    const settings=config();
    if (settings.mode!=='live') throw new SafeError('probe.mode','probe requires ALTEGIO_TOKEN_MODE=live and OAuth credentials.',3);
    const store=new Store(settings.database);
    try { const result=await probe(location,tokenProvider({...settings,scope:settings.scope || 'clients:read'},store)); console.log(JSON.stringify(result)); if(result.status<200 || result.status>=300) process.exitCode=1; }
    finally {store.close();}
  } else if (command==='reconcile') {
    const settings=config(), client=installationClient(settings);
    if (!client) console.log(JSON.stringify({command,schema_version:1,ok:true,exit_code:0,...skipped}));
    else {
      const store=new Store(settings.database);
      try {
        const result=await reconcile(settings,store,client), ok=result.status!=='incomplete';
        process.exitCode=ok?0:1;
        console.log(JSON.stringify({command,schema_version:1,ok,exit_code:ok?0:1,...result}));
      }
      finally {store.close();}
    }
  } else throw new SafeError('usage','Unknown command. Use --help.',2);
} catch(e) {
  const exitCode=e instanceof SafeError?e.exitCode:(e as NodeJS.ErrnoException)?.code?.startsWith('ERR_PARSE_ARGS')?2:1;
  console.log(JSON.stringify({command,schema_version:1,ok:false,exit_code:exitCode,error:safeError(e)})); process.exitCode=exitCode;
}
