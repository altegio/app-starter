import type { Config } from '../config.ts';
import { positiveId } from '../config.ts';
import type { Store } from '../store/index.ts';
import { SafeError } from '../errors.ts';
import { installationClient } from './installations.ts';
import type { InstallationClient } from './installations.ts';
export const API = 'https://api.alteg.io';
export type Token = { accessToken: string; tokenType: 'Bearer'; scope: string; expiresAt: number };
export type Transport = (url: string, init?: RequestInit) => Promise<Response>;
const oauthErrors = new Set(['invalid_request','invalid_client','unauthorized_client','invalid_grant','invalid_scope','invalid_target','unsupported_grant_type','temporarily_unavailable']);
async function exchange(config: Config, transport: Transport, body: URLSearchParams) {
  let response: Response;
  try {
    response = await transport(`${API}/oauth/token`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/x-www-form-urlencoded',Authorization:'Basic '+Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString('base64')},body});
  } catch { throw new SafeError('token_network','Token endpoint unavailable: network failure or timeout.'); }
  let data: any;
  try { data = await response.json(); } catch { throw new SafeError('token_response','Token endpoint returned an invalid response.'); }
  if (!response.ok) {
    const code = oauthErrors.has(data?.error) ? data.error : 'token_http_error';
    throw new SafeError(code,`Token request failed: ${code} (HTTP ${response.status}).`);
  }
  if (typeof data?.access_token !== 'string' || !data.access_token || data.token_type !== 'Bearer' || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || (data.scope !== undefined && (typeof data.scope !== 'string' || !/^[a-zA-Z0-9_: .-]*$/.test(data.scope)))) throw new SafeError('token_response','Token endpoint returned an invalid response.');
  return {accessToken:data.access_token as string,scope:(data.scope ?? '') as string,expiresIn:data.expires_in as number};
}
export function tokenProvider(config: Config, store: Store, transport: Transport = fetch, now = Date.now, installations: InstallationClient | null = installationClient(config,transport,now)) {
  const cache = new Map<number, {generation:number; token:Token}>();
  /** Returns a Location token only for a locally known active installation.
   * Cache is per Location/generation, expires 60s early; no refresh token.
   * A new provider on process restart is required after credential rotation.
   * In live mode the installation is read again after the exchange; the token is returned and cached only
   * when that installation is the one bound to the current generation. */
  return async function getLocationToken(location: number): Promise<Token> {
    if (!positiveId(location)) throw new SafeError('invalid_location','Location id must be a positive integer.',2);
    if (config.locationId && location !== config.locationId) throw new SafeError('location_restricted','ALTEGIO_LOCATION_ID limits this process to another Location.');
    const state = store.state(location);
    if (state.state !== 'active' || state.uncertain) { cache.delete(location); throw new SafeError('installation_not_active','Installation is not known active. Receive installation.created first.'); }
    const cached = cache.get(location);
    if (cached?.generation === state.generation && cached.token.expiresAt > now()+60000) return cached.token;
    let token: Token;
    if (config.mode === 'fake') token = { accessToken:'offline-placeholder',tokenType:'Bearer',scope:config.fakeScopes,expiresAt:now()+3600000 };
    else {
      const body = new URLSearchParams({grant_type:'client_credentials',location_id:String(location),resource:`${API}/api/v3`});
      if (config.scope) body.set('scope',config.scope);
      const issued = await exchange(config,transport,body);
      token = {accessToken:issued.accessToken,tokenType:'Bearer',scope:issued.scope,expiresAt:now()+issued.expiresIn*1000};
      if (installations) {
        const revision = store.revision(location);
        let bound = false;
        try { const reading = await installations.get(location); bound = store.observe(location,revision,reading) && reading.id !== null && store.installationId(location) === reading.id; }
        catch { bound = false; }
        if (!bound) throw new SafeError('installation_replaced','The installation in this Location could not be confirmed after the token exchange; no token was returned.');
      }
    }
    const after = store.state(location);
    if (after.state !== 'active' || after.uncertain || after.generation !== state.generation) throw new SafeError('installation_not_active');
    cache.set(location,{generation:state.generation,token}); return token;
  };
}
/** The application token, for the app's own installation routes only; it carries no Location and no data scopes. */
export type ApplicationToken = { kind: 'application'; accessToken: string; tokenType: 'Bearer'; expiresAt: number };
export function applicationTokenProvider(config: Config, transport: Transport = fetch, now = Date.now) {
  let cached: ApplicationToken | undefined;
  return async function getApplicationToken(): Promise<ApplicationToken> {
    if (cached && cached.expiresAt > now()+60000) return cached;
    if (config.mode === 'fake') cached = {kind:'application',accessToken:'offline-placeholder',tokenType:'Bearer',expiresAt:now()+3600000};
    else {
      const issued = await exchange(config,transport,new URLSearchParams({grant_type:'client_credentials'}));
      cached = {kind:'application',accessToken:issued.accessToken,tokenType:'Bearer',expiresAt:now()+issued.expiresIn*1000};
    }
    return cached;
  };
}
export async function probe(location: number, getLocationToken: (id:number)=>Promise<Token>, transport: Transport = fetch) {
  const token = await getLocationToken(location);
  let response: Response;
  try { response = await transport(`${API}/api/v3/locations/${location}/clients?limit=1`,{headers:{Authorization:`Bearer ${token.accessToken}`,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(5000)}); }
  catch { throw new SafeError('probe_network','Clients endpoint unavailable: network failure or timeout.'); }
  if (!response.ok) return {status:response.status,scope:token.scope,rows:0};
  let data: any;
  try { data = await response.json(); } catch { throw new SafeError('probe_response','Clients endpoint returned invalid JSON.'); }
  if (!Array.isArray(data?.data)) throw new SafeError('probe_response','Clients endpoint response has no data array.');
  return {status:response.status,scope:token.scope,rows:data.data.length};
}
