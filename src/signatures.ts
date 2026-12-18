import { createHmac, timingSafeEqual } from 'node:crypto';
import { positiveId } from './config.ts';
import { SafeError } from './errors.ts';
export function sign(key: Buffer, payload: string, encoding: 'hex'|'base64' = 'hex'): string { return createHmac('sha256', key).update(payload).digest(encoding); }
export function webhookSignature(key: Buffer, id: string, timestamp: number|string, body: string|Buffer): string {
  return 'v1,' + createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64');
}
export function equal(a: string, b: string): boolean { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x,y); }
export function verifyWebhook(key: Buffer, headers: Record<string, string | string[] | undefined>, body: Buffer, now = Date.now()/1000): void {
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'], sig = headers['webhook-signature'];
  if (typeof id !== 'string' || typeof ts !== 'string' || typeof sig !== 'string' || !id || !sig) throw new SafeError('missing_header');
  if (!/^\d+$/.test(ts) || !Number.isSafeInteger(Number(ts))) throw new SafeError('invalid_timestamp');
  if (Math.abs(now - Number(ts)) > 300) throw new SafeError('timestamp_out_of_range');
  const candidates = sig.split(' ');
  if (candidates.length > 8) throw new SafeError('too_many_signatures');
  const expected = webhookSignature(key,id,ts,body);
  if (!candidates.some(s => equal(s, expected))) throw new SafeError('invalid_signature');
}
export function verifyLink(key: Buffer, raw: string, kind: 'setup'|'frame', now = Math.floor(Date.now()/1000), maxAgeSeconds = 43200): number[] {
  const query = new URLSearchParams(raw);
  const fields = ['location_id','user_id','timestamp','signature'];
  if (kind === 'setup') fields.push('location_ids');
  else fields.push('entity_type','entity_id','lang','user_team_member_id');
  for (const name of fields) if (query.getAll(name).length > 1) throw new SafeError('invalid_link');
  const ids = (query.get(kind === 'setup' ? 'location_ids' : 'location_id') || '').split(',');
  if (!ids.every(positiveId) || (kind === 'frame' && ids.length !== 1)) throw new SafeError('invalid_link');
  const canonical = [...new Set(ids.map(Number))].sort((a,b)=>a-b).join(',');
  if (canonical !== ids.join(',')) throw new SafeError('invalid_link');
  let payload = `setup.${canonical}`;
  if (kind === 'frame' || query.has('user_id') || query.has('timestamp')) {
    const user = query.get('user_id'), timestamp = query.get('timestamp');
    if (!positiveId(user) || !positiveId(timestamp)) throw new SafeError('invalid_link');
    if (now - Number(timestamp) > maxAgeSeconds || Number(timestamp) - now > 300) throw new SafeError('timestamp_out_of_range');
    if (kind === 'setup') payload += `.${user}.${timestamp}`;
  }
  const signature = query.get('signature') || '';
  if (kind === 'frame') {
    const at = raw.lastIndexOf('&signature=');
    if (!query.get('entity_type') || at < 0 || raw.slice(at) !== '&signature='+signature) throw new SafeError('invalid_link');
    // URLSearchParams would change the bytes signed by Altegio (for example %20 to +).
    payload = 'frame.' + raw.slice(0,at);
  }
  if (!equal(signature, sign(key, payload))) throw new SafeError('invalid_signature');
  return ids.map(Number);
}
