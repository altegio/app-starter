import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SafeError } from '../src/errors.ts';
const path = new URL('../AGENTS.md',import.meta.url);
export const mapURL = 'https://developer.alteg.io/en/agents/start.md';
export const hash = (s:string) => createHash('sha256').update(s).digest('hex');
const pattern = /<!-- altegio:capability-map:start source=(\S+) sha256=([a-f0-9]{64}) -->\n([\s\S]*?)<!-- altegio:capability-map:end -->/;
export function checkRules(text = readFileSync(path,'utf8')) {
  const block=text.match(pattern);
  if (!block || !block[3].trim() || hash(block[3])!==block[2] || (text.match(/altegio:capability-map:start/g)||[]).length!==1) throw new SafeError('rules.map-markers','Capability map block was edited by hand. Run refresh-map.');
  if (Buffer.byteLength(text)>8192) throw new SafeError('rules.size','AGENTS.md exceeds 8 KB.');
  return block;
}
export async function refreshMap(check: boolean, transport: typeof fetch = fetch) {
  const source = process.env.CAPABILITY_MAP_URL || mapURL;
  const url = new URL(source);
  if (url.protocol!=='https:' || url.username || url.password) throw new SafeError('map.url','Capability map URL must be HTTPS.');
  let response: Response;
  try { response=await transport(url,{redirect:'error',signal:AbortSignal.timeout(10000)}); }
  catch { throw new SafeError('map.network','Cannot fetch capability map; network unavailable.'); }
  if (!response.ok) throw new SafeError('map.http',`Capability map HTTP ${response.status}.`);
  const page=await response.text();
  if (/<html|<!doctype/i.test(page)) throw new SafeError('map.content','Portal response is not a compact Markdown map.');
  const content=source===mapURL ? page.match(/^### Step 3\. Choose the path\n[\s\S]+?(?=^### Step 4\.)/m)?.[0].trimEnd() ?? '' : page;
  if (source===mapURL && !content.includes('https://developer.alteg.io/en/b2b-v3/installation-events.md')) throw new SafeError('map.content','Missing app paths in the coding agent guide.');
  if (!content.trim() || Buffer.byteLength(content)>6000 || /altegio:capability-map:/.test(content)) throw new SafeError('map.content','Portal response is not a compact Markdown map (limit 6 KB).');
  const body=content.endsWith('\n')?content:content+'\n';
  const text=readFileSync(path,'utf8'), old=checkRules(text);
  if (check) { if (old[3]!==body || old[1]!==source) throw new SafeError('map.stale','Capability map differs from portal. Run refresh-map.'); }
  else {
    const next=text.replace(pattern,()=>`<!-- altegio:capability-map:start source=${source} sha256=${hash(body)} -->\n${body}<!-- altegio:capability-map:end -->`);
    checkRules(next); writeFileSync(path,next);
  }
  return {status:'pass',message:check?'Capability map matches portal.':'Capability map fetched.'};
}
