import type { Config } from '../config.ts';
import { positiveId } from '../config.ts';
import { SafeError } from '../errors.ts';
import { API, applicationTokenProvider } from './token.ts';
import type { ApplicationToken, Transport } from './token.ts';
export type Reading = { status: 'active'|'frozen'|'pending'|'deleted'; id: number|null; installedAt?: number|null };
export type Listed = { id: number; locationId: number; status: 'active'|'frozen'|'pending'; installedAt: number };
const statuses = ['active','frozen','pending'];
async function call(url: string, getApplicationToken: () => Promise<ApplicationToken>, transport: Transport) {
  const token = await getApplicationToken();
  if (token?.kind !== 'application') throw new SafeError('wrong_token','Installation routes take the application token, never a Location token.');
  let response: Response;
  try { response = await transport(url,{headers:{Authorization:`Bearer ${token.accessToken}`,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(5000)}); }
  catch { throw new SafeError('installation_network','Installation endpoint unavailable: network failure or timeout.'); }
  let data: any;
  try { data = await response.json(); } catch { data = undefined; }
  return {response, data};
}
function installation(item: any, appId: number): Listed {
  if (item?.object !== 'installation' || !Number.isSafeInteger(item.id) || !positiveId(item.id) || item.marketplace_app_id !== appId || !Number.isSafeInteger(item.location_id) || !positiveId(item.location_id) || !statuses.includes(item.status) || typeof item.installed_at !== 'string' || !Number.isFinite(Date.parse(item.installed_at))) throw new SafeError('installation_response','Installation endpoint returned an invalid response.');
  return {id:item.id,locationId:item.location_id,status:item.status,installedAt:Date.parse(item.installed_at)};
}
function failed(response: Response, data: any): never {
  if (response.status === 404) throw new SafeError('installation_route_closed','Installation route answered 404 resource_not_found: check ALTEGIO_APP_ID and the OAuth client.');
  throw new SafeError('installation_http_error',`Installation request failed (HTTP ${response.status}${typeof data?.code === 'string' && /^[a-z_]{1,64}$/.test(data.code) ? ', '+data.code : ''}).`);
}
/** GET /marketplace_apps/{marketplace_app_id}/installations/{location_id}; 404 installation_not_found means deleted. */
export async function getInstallation(appId: number, location: number, getApplicationToken: () => Promise<ApplicationToken>, transport: Transport = fetch): Promise<Reading> {
  const {response, data} = await call(`${API}/api/v3/marketplace_apps/${appId}/installations/${location}`,getApplicationToken,transport);
  if (response.status === 404 && data?.code === 'installation_not_found') return {status:'deleted',id:null,installedAt:null};
  if (!response.ok) failed(response,data);
  const item = installation(data,appId);
  if (item.locationId !== location) throw new SafeError('installation_response','Installation endpoint returned an invalid response.');
  return {status:item.status,id:item.id,installedAt:item.installedAt};
}
/** GET /marketplace_apps/{marketplace_app_id}/installations, every page. Deleted installations are not listed. */
export async function listInstallations(appId: number, getApplicationToken: () => Promise<ApplicationToken>, transport: Transport = fetch): Promise<Listed[]> {
  const items: Listed[] = [], cursors = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    const query = new URLSearchParams({limit:'100'});
    if (cursor) query.set('cursor',cursor);
    const {response, data} = await call(`${API}/api/v3/marketplace_apps/${appId}/installations?${query}`,getApplicationToken,transport);
    if (!response.ok) failed(response,data);
    if (data?.object !== 'list' || !Array.isArray(data.data) || typeof data.has_more !== 'boolean' || (data.next_cursor !== null && typeof data.next_cursor !== 'string') || (data.has_more && !data.next_cursor)) throw new SafeError('installation_response','Installation list returned an invalid response.');
    for (const item of data.data) items.push(installation(item,appId));
    if (!data.has_more) return items;
    if (cursors.has(data.next_cursor)) throw new SafeError('installation_list_cursor_repeated','Installation list repeated a cursor; the comparison stopped.');
    cursors.add(data.next_cursor);
    cursor = data.next_cursor;
  }
}
export type InstallationClient = { get: (location: number) => Promise<Reading>; list: () => Promise<Listed[]> };
/** Platform reads with the application token. Fake mode reads nothing: the event-derived state stays. */
export function installationClient(config: Config, transport: Transport = fetch, now = Date.now): InstallationClient | null {
  if (config.mode === 'fake') return null;
  const getApplicationToken = applicationTokenProvider(config,transport,now);
  return { get: location => getInstallation(config.appId,location,getApplicationToken,transport), list: () => listInstallations(config.appId,getApplicationToken,transport) };
}
