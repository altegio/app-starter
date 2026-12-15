// Test-only preload for CLI child processes: answers api.alteg.io requests from
// FAKE_ALTEGIO (JSON map of URL path to [status, body]) without opening a socket.
const routes=JSON.parse(process.env.FAKE_ALTEGIO || '{}');
const original=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
  const url=new URL(String(input));
  if(url.origin!=='https://api.alteg.io') return original(input,init);
  const route=routes[url.pathname];
  if(!route) throw new Error('No fake route');
  return Response.json(route[1],{status:route[0]});
};
