import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,copyFile,writeFile,readFile} from 'node:fs/promises';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {endpointFor,requestManager} from '../src/multi-chat-manager.mjs';
import {launchManager} from '../src/launch-multi-chat-manager.mjs';
import {shortMirrorRoot,socketBudget} from './fixtures/standalone-paths.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<300;i++){if(await fn())return;await delay(10);}throw Error('fixture barrier deadline');}
async function control(address,op){await new Promise((resolve,reject)=>{const s=net.createConnection(address);s.on('error',reject);s.on('connect',()=>s.end(op+'\n'));s.on('data',()=>{});s.on('close',resolve);});}
for(const mode of ['early','timeout','send-error','send-throw','legacy','unconfirmed','delayed-error','shown'])test(`real product entry simulated callback order: ${mode}`,async t=>{
 const root=await shortMirrorRoot(path.resolve('.'));
 const address=endpointFor(root), ipc=process.platform==='win32'?`\\\\.\\pipe\\atc-order-${randomUUID()}`:path.join(root,'control.sock');
 const budget=socketBudget(process.platform,[address,ipc]);
 if(!budget.safe){t.skip(budget.reason);return;}
 await mkdir(path.join(root,'src'));
 for(const name of ['multi-chat-manager.mjs','multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs'])await copyFile(path.resolve('src',name),path.join(root,'src',name));
 const original=await readFile('src/multi-chat-manager.mjs');const mirror=await readFile(path.join(root,'src/multi-chat-manager.mjs'));
 assert.deepEqual(mirror,original);console.log('mirror SHA',createHash('sha256').update(mirror).digest('hex'));
 await writeFile(path.join(root,'src/status-window.mjs'),'export const createNativeRenderer = options => globalThis.orderRenderer(options);\n');
 const log=path.join(root,'events.log');await writeFile(log,'');let child,exitPromise,forced=false;
 const events=()=>readFile(log,'utf8');
 let legacy;const legacySockets=new Set(),legacyCalls=[];
 try{
  if(mode==='legacy'){
   await mkdir(path.join(root,'.cache'));
   legacy=net.createServer(socket=>{
    legacySockets.add(socket);socket.on('close',()=>legacySockets.delete(socket));socket.on('error',()=>{});
    socket.once('data',data=>{const op=JSON.parse(data).op;legacyCalls.push(op);
     socket.end(JSON.stringify(op==='display_confirmed'?{ok:false,error:'invalid request'}:{ok:true})+'\n');});
   });
   await new Promise((r,j)=>{legacy.once('error',j);legacy.listen(address,r);});
  }
  const result=launchManager({timeoutMs:mode==='timeout'?150:3000,forkWorker:()=>{
   child=fork(path.join(root,'src/multi-chat-manager.mjs'),[],{execArgv:['--import',pathToFileURL(path.resolve('tests/handshake-order-preloader.mjs')).href],env:{...process.env,ATC_ORDER_CONTROL:ipc,ATC_ORDER_LOG:log,ATC_ORDER_MODE:mode==='timeout'?'early':mode},stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
   exitPromise=once(child,'exit');child.stderr.on('data',d=>console.log('worker stderr',d.toString()));return child;
  }});
  let report;
  if(mode==='unconfirmed'){
   await until(async()=>(await events()).includes('renderer'));
   assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
   const at=new Date().toISOString();
   report={threadId:randomUUID(),instanceId:randomUUID(),sequence:1,startedAt:at,sentAt:at,state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null};
   assert.deepEqual(await requestManager({op:'bridge',report},{endpoint:address}),{ok:true});
   console.log('BARRIER primary random endpoint listening and synthetic bridge accepted before unconfirmed');
   await control(ipc,'unconfirmed');
  }
  if(mode==='early'){await until(async()=>(await events()).includes('renderer'));child.disconnect();}
  assert.equal(await result,['shown','delayed-error'].includes(mode)?0:2);
  if(mode==='unconfirmed'){
   await until(async()=>(await events()).includes('worker-disconnect'));
   await control(ipc,'release');
   await until(async()=>(await events()).includes('callback-release'));
   assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
   // Reuse the already accepted emission time: this tests sequence continuity,
   // not two Windows processes' millisecond wall-clock agreement. A fresh
   // parent timestamp can be 1ms ahead of the worker and is correctly refused.
   assert.deepEqual(await requestManager({op:'bridge',report:{...report,sequence:2}},{endpoint:address}),{ok:true});
   assert.deepEqual(await requestManager({op:'hook',event:{event:'Stop',sessionId:report.threadId,project:'owned',turnId:randomUUID(),at:new Date().toISOString(),toolName:null,toolUseId:null,subagent:false}},{endpoint:address}),{ok:true});
   const snapshot=await requestManager({op:'snapshot'},{endpoint:address});assert.equal(snapshot.snapshot.version,1);
   await delay(1100);
   assert.equal((await events()).split('\n').filter(line=>line==='renderer').length,1,'heartbeat must not reopen display');
   assert.deepEqual(await requestManager({op:'display_confirmed'},{endpoint:address,timeoutMs:2000}),{ok:true,display:'unconfirmed'});
   assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
   assert.deepEqual(await requestManager({op:'bridge',report:{...report,sequence:3}},{endpoint:address}),{ok:true});
   assert.deepEqual(await requestManager({op:'display_confirmed'},{endpoint:address,timeoutMs:2000}),{ok:true,display:'shown'});
   console.log('SURVIVED unconfirmed callback; same bridge advanced; Hook and snapshot accepted; explicit recovery shown');
   await control(ipc,'close');
  }
  if(['shown','delayed-error'].includes(mode)){
   await until(async()=>(await events()).includes('worker-disconnect'));
   const barrier=await events();assert.ok(barrier.includes('send:shown'));assert.ok(!barrier.includes('callback-release'));
   console.log('BARRIER supervisor received shown; worker disconnect before callback release');
   assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
   await control(ipc,'release');if(mode==='shown')await control(ipc,'close');
  }
  await Promise.race([exitPromise,delay(3000).then(()=>{throw Error('owned worker did not exit');})]);
  if(mode==='legacy'){
   assert.deepEqual(legacyCalls,['display_confirmed','display']);
   assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
  }else await assert.rejects(requestManager({op:'ping'},{endpoint:address,timeoutMs:100}));
 }catch(error){
  console.log('owned primary failure',mode,error.stack);
  throw error;
 }finally{
  if(child && child.exitCode===null && child.signalCode===null){try{await control(ipc,'close');}catch(error){console.log('owned control close error',error.code);}await delay(50);if(child.exitCode===null&&child.signalCode===null){forced=true;child.kill();}await exitPromise;}
  for(const socket of legacySockets)socket.destroy();
  if(legacy)await new Promise(r=>legacy.close(r));
  console.log('owned cleanup',mode,child?.pid,child?.exitCode,child?.signalCode,{forced},await events());
  assert.equal(forced,false,'forced owned cleanup is a failure, not successful shutdown');
 }
});
