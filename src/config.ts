import { SafeError } from './errors.ts';
export function positiveId(value: unknown): boolean { return /^(?:[1-9]\d*)$/.test(String(value)) && Number.isSafeInteger(Number(value)); }
export function signingKey(secret: string): Buffer {
  const fail = (message: string): never => { throw new SafeError('config.webhook_secret', message, 3); };
  if (!secret) fail('ALTEGIO_WEBHOOK_SECRET is not set. Copy it from Developer Hub into .env yourself; do not paste it into chat.');
  if (secret.startsWith('ag_cs_')) fail('ALTEGIO_WEBHOOK_SECRET looks like a client secret; use the whsec_ webhook secret.');
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) fail('ALTEGIO_WEBHOOK_SECRET must be whsec_ followed by base64.');
  const encoded = secret.slice(6), key = Buffer.from(encoded, 'base64');
  if (key.toString('base64') !== encoded) fail('ALTEGIO_WEBHOOK_SECRET must use canonical base64.');
  if (key.length < 24) fail('ALTEGIO_WEBHOOK_SECRET decodes to fewer than 24 bytes; copy the whole value again.');
  return key;
}
export function config(env: NodeJS.ProcessEnv = process.env) {
  const key = signingKey(env.ALTEGIO_WEBHOOK_SECRET || '');
  if (!positiveId(env.ALTEGIO_APP_ID)) throw new SafeError('config.app_id', 'ALTEGIO_APP_ID must be a positive integer.', 3);
  const mode = env.ALTEGIO_TOKEN_MODE || 'fake';
  if (!['fake','live'].includes(mode)) throw new SafeError('config.token_mode', 'ALTEGIO_TOKEN_MODE must be fake or live.', 3);
  if (mode === 'live' && (!env.ALTEGIO_CLIENT_ID || !env.ALTEGIO_CLIENT_SECRET)) throw new SafeError('config.credentials', 'Live mode requires ALTEGIO_CLIENT_ID and ALTEGIO_CLIENT_SECRET.', 3);
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SafeError('config.port', 'PORT must be 1–65535.', 3);
  const linkMaxAgeSeconds = Number(env.ALTEGIO_LINK_MAX_AGE_SECONDS || 43200);
  if (!Number.isSafeInteger(linkMaxAgeSeconds) || linkMaxAgeSeconds < 0) throw new SafeError('config.link_age', 'ALTEGIO_LINK_MAX_AGE_SECONDS must be a non-negative integer.', 3);
  const erpOrigins = (env.ALTEGIO_ERP_ORIGINS || 'https://app.alteg.io').split(/[,\s]+/);
  if (!erpOrigins.every(origin => { try { const url = new URL(origin); return url.protocol === 'https:' && url.origin === origin; } catch { return false; } })) throw new SafeError('config.erp_origins', 'ALTEGIO_ERP_ORIGINS must be a space- or comma-separated list of https:// origins.', 3);
  if (env.ALTEGIO_LOCATION_ID && !positiveId(env.ALTEGIO_LOCATION_ID)) throw new SafeError('config.location_id', 'ALTEGIO_LOCATION_ID must be empty or a positive integer.', 3);
  const locationId = env.ALTEGIO_LOCATION_ID ? Number(env.ALTEGIO_LOCATION_ID) : null;
  return { locationId, linkMaxAgeSeconds, erpOrigins, key, appId: Number(env.ALTEGIO_APP_ID), mode, clientId: env.ALTEGIO_CLIENT_ID || '', clientSecret: env.ALTEGIO_CLIENT_SECRET || '', scope: env.ALTEGIO_SCOPE || '', fakeScopes: env.FAKE_SCOPES || '', host: env.HOST || '127.0.0.1', port, database: env.DATABASE_PATH || './data/app.db' };
}
export type Config = ReturnType<typeof config>;
