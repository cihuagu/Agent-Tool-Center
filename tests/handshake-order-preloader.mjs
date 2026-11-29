import net from 'node:net';
import { appendFileSync } from 'node:fs';
const log = event => appendFileSync(process.env.ATC_ORDER_LOG, event+'\n');
let releaseShown, options, held, creations=0;
globalThis.orderRenderer = async o => {
  options=o; log('renderer'); creations++; o.signal.addEventListener('abort',()=>releaseShown?.(false),{once:true});
  return {shown:process.env.ATC_ORDER_MODE==='early'||(process.env.ATC_ORDER_MODE==='unconfirmed'&&creations===1)?new Promise(r=>releaseShown=r):Promise.resolve(!(process.env.ATC_ORDER_MODE==='unconfirmed'&&creations===2)),write(){},async close(){log('renderer-close');releaseShown?.(false);return {cleanupFailed:false};}};
};
const send=process.send.bind(process);
process.send=(message, callback)=>{
  log('send:'+message.display);
  if(process.env.ATC_ORDER_MODE==='send-throw')throw Error('controlled synchronous send failure');
  if(process.env.ATC_ORDER_MODE==='send-error') {queueMicrotask(()=>callback(Error('controlled send failure')));return false;}
  return send(message,error=>{log('transport-callback');held=()=>{log('callback-release');callback(process.env.ATC_ORDER_MODE==='delayed-error'?Error('controlled error after disconnect'):error);};});
};
const server=net.createServer(socket=>socket.once('data',data=>{
  const op=data.toString().trim();
  if(op==='release')held?.();
  if(op==='shown')releaseShown?.(true);
  if(op==='unconfirmed')releaseShown?.(false);
  if(op==='close')options?.onUserClose();
  socket.end('ok\n');
}));
server.listen(process.env.ATC_ORDER_CONTROL);
process.on('disconnect',()=>log('worker-disconnect'));
// The control server must not keep an otherwise closed owned manager alive.
server.unref();
