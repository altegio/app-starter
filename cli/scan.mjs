import { readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
// Exact public test-vector allowlist. No file-wide exclusions for tests.
const publicVectors = new Set(['whsec_'+'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw','whsec_'+'RSMfutMthCHHz+7jJkKn4zYyVPG/I/Th739hMkivZJc=']);
export function scan(root = process.cwd(), git = execFileSync) {
  const files = git('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
  const problems = new Set();
  for (const file of files) {
    const text = readFileSync(join(root,file),'utf8');
    for (const match of text.matchAll(/\b(?:whsec_[A-Za-z0-9+/]+={0,2}|ag_(?:key|at|rt|cs)_[A-Za-z0-9_-]+|(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{20,})/g)) {
      if (!publicVectors.has(match[0])) problems.add(file);
    }
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) problems.add(file);
    if (basename(file)==='.env.example' && /^\w+=.+$/m.test(text)) problems.add(file);
  }
  return [...problems];
}
if (process.argv[1] && realpathSync(new URL(import.meta.url)) === realpathSync(process.argv[1])) {
  const problems=scan();
  if(problems.length) {console.error('Secret scan failed in: '+problems.join(', '));process.exitCode=1;}
  else console.log('Secret scan passed (git tracked and non-ignored untracked files; exact public vectors allowlisted).');
}
