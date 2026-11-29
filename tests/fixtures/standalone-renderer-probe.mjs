import net from 'node:net';
import {appendFileSync} from 'node:fs';
const log = value => appendFileSync(process.env.OWN_LOG, JSON.stringify({value,at:Date.now(),pid:process.pid})+'\n');
let options, release;
log({connected:!!process.connected,send:typeof process.send});
globalThis.ownedRenderer = async value => {
  options=value; log('renderer-created');
  value.signal.addEventListener('abort',()=>{log('aborted');release?.(false);},{once:true});
  return {shown:new Promise(resolve=>release=resolve),write(){log('write');},async close(){log('renderer-close');release?.(false);return {cleanupFailed:false};}};
};
const server=net.createServer(socket=>socket.once('data',data=>{
  const op=data.toString().trim();
  if(op==='shown'){log('shown-release');release(true);}
  if(op==='unconfirmed'){log('unconfirmed-release');release(false);}
  if(op==='close'){log('user-close');options.onUserClose();}
  setImmediate(()=>setImmediate(()=>{log('callback-barrier:'+op);socket.end('ok\n',()=>{if(op==='close')closeControl();});}));
}));
server.listen(process.env.OWN_CONTROL,()=>log('control-ready'));server.unref();
let closing=false;
function closeControl(){
  if(closing)return;
  closing=true;
  server.close(error=>{if(error)throw error;log('control-closed');});
}
process.on('disconnect',()=>{log('disconnect');closeControl();});
process.once('beforeExit',closeControl);
process.on('exit',code=>log({exit:code}));
