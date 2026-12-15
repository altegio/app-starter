// Loaded before every test and inherited by CLI child processes. Block net/TLS
// sockets outside literal loopback, including fetch/undici connections.
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const original=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args) {
  let first=args[0];
  if(Array.isArray(first)) first=first[0];
  const host=typeof first==='object' ? first.host : typeof args[1]==='string' ? args[1] : 'localhost';
  const path=typeof first==='object' ? first.path : typeof first==='string' && !/^\d+$/.test(first) ? first : undefined;
  if(path || !['127.0.0.1','::1','localhost',undefined].includes(host)) throw new Error('Tests may only open loopback sockets');
  return original.apply(this,args);
};
syncBuiltinESMExports();
