import type { Config } from './config.ts';
import type { Store } from './store/index.ts';
import type { InstallationClient, Listed, Reading } from './platform/installations.ts';
import { SafeError } from './errors.ts';
type Log = (row: object) => void;
export const skipped = {status:'skip' as const, message:'Fake token mode: the platform is not read; nothing was compared.'};
const reason = (e: unknown) => e instanceof SafeError ? e.code : 'unavailable';
/** Reads the current installation and saves it as the Location state. On failure the event-derived state stays.
 * Skipped for a Location closed locally (no creation event, or deleted): a reading can never open it. */
export async function checkInstallation(store: Store, client: InstallationClient, location: number, log: Log): Promise<'saved'|'superseded'|'failed'|'skipped'> {
  const revision = store.revision(location);
  if (!revision.generation || store.state(location).state === 'deleted') return 'skipped';
  try {
    const saved = store.observe(location, revision, await client.get(location));
    log({ts:new Date().toISOString(),level:'info',msg:'installation.checked',outcome:saved ? store.state(location).state : 'superseded',locationId:location});
    return saved ? 'saved' : 'superseded';
  } catch (e) { log({ts:new Date().toISOString(),level:'warn',msg:'installation.check_failed',outcome:reason(e),locationId:location}); return 'failed'; }
}
/** Compares saved Locations with the app's installations on the platform.
 * A Location missing from the list is confirmed with a single read before it is closed.
 * Locations without a created event, and deleted generations, are counted, never opened.
 * `incomplete` when a confirmation read failed; the counts are kept. */
export async function reconcile(config: Config, store: Store, client: InstallationClient | null, log: Log = () => {}) {
  if (!client) return skipped;
  const restricted = config.locationId;
  const saved = store.locations().filter(location => !restricted || location === restricted);
  const revisions = new Map(saved.map(location => [location, store.revision(location)]));
  const platform = new Map<number, Reading>();
  if (restricted) { const reading = await client.get(restricted); if (reading.status !== 'deleted') platform.set(restricted, reading); }
  else for (const item of await client.list()) platform.set(item.locationId, {status:item.status,id:item.id,installedAt:item.installedAt});
  let compared = 0, changed = 0, failed = 0, unmatched = 0;
  for (const location of saved) {
    const before = store.state(location);
    if (!before.generation || before.state === 'deleted') { if (platform.has(location)) unmatched++; continue; }
    compared++;
    let reading: Reading, revision = revisions.get(location)!;
    try {
      const listed = platform.get(location);
      if (listed || restricted) reading = listed ?? {status:'deleted',id:null,installedAt:null};
      else { revision = store.revision(location); reading = await client.get(location); }
    }
    catch (e) { failed++; log({ts:new Date().toISOString(),level:'warn',msg:'reconcile.check_failed',outcome:reason(e),locationId:location}); continue; }
    store.observe(location, revision, reading);
    const after = store.state(location);
    if (after.state !== before.state || after.uncertain !== before.uncertain) changed++;
  }
  for (const location of platform.keys()) if (!revisions.has(location)) unmatched++;
  return {status:failed ? 'incomplete' as const : 'pass' as const, compared, changed, failed, unmatched};
}
