import { createHash } from 'node:crypto';

export function framePage(text: string, origins: string[]) {
  const escaped = text.replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
  const targets = JSON.stringify(origins).replace(/</g,'\\u003c');
  // Queue after load, then retry for five seconds for late ERP listeners.
  const script = `window.addEventListener('load',()=>{let remaining=20;const ready=()=>{for(const origin of ${targets}){window.parent.postMessage({type:"iframe_ready",payload:null},origin);}if(remaining-->0)setTimeout(ready,250);};setTimeout(ready,0);},{once:true});`;
  const hash = createHash('sha256').update(script).digest('base64');
  return {
    html: `<!doctype html><html><head><meta charset="utf-8"><title>Client tab</title></head><body><pre>${escaped}</pre><script>${script}</script></body></html>`,
    csp: `frame-ancestors ${origins.join(' ')}; default-src 'none'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`,
  };
}
