import { config } from './config.ts';
import { Store } from './store/index.ts';
import { createApp } from './server.ts';
import { realpathSync } from 'node:fs';
import { safeError, SafeError } from './errors.ts';
import { installationClient } from './platform/installations.ts';
import { tokenProvider } from './platform/token.ts';
import { reconcile } from './reconcile.ts';
export async function recoverOnStart(app: Pick<ReturnType<typeof createApp>, 'drain'>, log: (row: object)=>void = row=>console.log(JSON.stringify(row)), restrictedLocation: number | null = null) {
  log({msg:'server.started'});
  if (restrictedLocation) log({msg:'server.location_restricted',locationId:restrictedLocation,outcome:'other_locations_wait'});
  await app.drain();
}
/** Runs now and every 24 hours; the timer does not keep the process alive. */
export function scheduleReconcile(run: () => Promise<object>, log: (row: object)=>void = row=>console.log(JSON.stringify(row)), every = 86400000) {
  const once = async () => {
    try { const result = await run() as {status?: string}; log({ts:new Date().toISOString(),level:result.status === 'incomplete' ? 'warn' : 'info',msg:'reconcile.done',...result}); }
    catch (e) { log({ts:new Date().toISOString(),level:'warn',msg:'reconcile.failed',outcome:e instanceof SafeError ? e.code : 'unavailable'}); }
  };
  void once();
  const timer = setInterval(() => { void once(); }, every);
  timer.unref();
  return timer;
}
if (process.argv[1] && realpathSync(new URL(import.meta.url)) === realpathSync(process.argv[1])) try {
  const settings = config(), store = new Store(settings.database), installations = installationClient(settings), app = createApp(settings,store,undefined,undefined,tokenProvider(settings,store,fetch,Date.now,installations),installations);
  let timer: NodeJS.Timeout | undefined;
  app.server.on('error',()=>{console.error(JSON.stringify({error:'server_start_failed'})); process.exitCode=1; store.close();});
  app.server.listen(settings.port,settings.host,()=>{ void recoverOnStart(app,undefined,settings.locationId).then(()=>{ timer = scheduleReconcile(()=>reconcile(settings,store,installations,row=>console.log(JSON.stringify(row)))); }); });
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{ clearInterval(timer); app.server.close(async()=>{ await app.drain(); store.close(); }); });
} catch(e) { console.error(JSON.stringify({error:safeError(e)})); process.exitCode=1; }
