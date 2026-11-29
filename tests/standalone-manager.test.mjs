import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,copyFile,lstat} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {endpointFor,requestManager} from '../src/multi-chat-manager.mjs';
import {socketBudget,shortMirrorRoot} from './fixtures/standalone-paths.mjs';

test('Unix socket negative and boundary budgets (pure simulation)', () => {
 for (const [platform,capacity] of [['linux',108],['darwin',104]]) {
  assert.equal(socketBudget(platform,['x'.repeat(capacity-1)]).safe,true);
  assert.equal(socketBudget(platform,['x'.repeat(capacity)]).safe,false);
  assert.equal(socketBudget(platform,['界'.repeat(Math.floor((capacity-1)/3))]).safe,true);
  assert.equal(socketBudget(platform,['界'.repeat(Math.ceil(capacity/3))]).safe,false);
 }
 assert.equal(socketBudget('freebsd',['short']).safe,false);
 const checkout='/home/runner/work/Agent-Tool-Center/Agent-Tool-Center';
 const root=path.posix.join(checkout,'.cache','abc','0');
 const sockets=[path.posix.join(root,'control.sock'),path.posix.join(root,'.cache',`atc-${'a'.repeat(24)}.sock`)];
 assert.equal(socketBudget('linux',sockets).safe,true,JSON.stringify(sockets));
 assert.equal(socketBudget('linux',sockets.map(s=>'/too-deep'.repeat(20)+s)).safe,false);
});

test('fresh isolated checkout creates its own missing cache exclusively', async () => {
 const fresh=await shortMirrorRoot(path.resolve('.'));
 await assert.rejects(lstat(path.join(fresh,'.cache')),{code:'ENOENT'});
 const first=await shortMirrorRoot(fresh),second=await shortMirrorRoot(fresh);
 assert.notEqual(first,second);
 assert.equal((await lstat(first)).isDirectory(),true);
 const marker=path.join(first,'owned-marker');await writeFile(marker,'preserved');
 await shortMirrorRoot(fresh);assert.equal(await readFile(marker,'utf8'),'preserved');
});

test('standalone entry residency and early IPC disconnect cleanup', async t => {
const base=process.platform==='win32'?path.resolve('.cache','standalone-test-'+randomUUID()):await shortMirrorRoot(path.resolve('.'));
if(process.platform!=='win32') {
 const roots=[0,1,2].map(index=>path.join(base,String(index)));
 const budget=socketBudget(process.platform,roots.flatMap(root=>[endpointFor(root),path.join(root,'control.sock')]));
 if(!budget.safe){t.skip(budget.reason);return;}
}
const hash=b=>createHash('sha256').update(b).digest('hex');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const manifest={};
await mkdir(path.join(base,'snapshot'),{recursive:true});
for(const name of ['multi-chat-manager.mjs','multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs']){
 const bytes=await readFile(path.resolve('src',name));await writeFile(path.join(base,'snapshot',name),bytes);manifest[name]=hash(bytes);
}
await copyFile(new URL('./fixtures/standalone-renderer-probe.mjs',import.meta.url),path.join(base,'preloader.mjs'));
await writeFile(path.join(base,'sha256.json'),JSON.stringify(manifest,null,2));
const results=[];
async function control(address,op){return new Promise((resolve,reject)=>{
 const socket=net.createConnection(address);socket.setTimeout(1000,()=>socket.destroy(Error('control timeout')));
 socket.on('error',reject);socket.on('connect',()=>socket.write(op+'\n'));socket.on('data',()=>{});socket.on('end',resolve);
});}
for(const mode of ['ipc-early-disconnect','standalone-shown','standalone-unconfirmed']){
 const root=path.join(base,process.platform==='win32'?mode+'-'+randomUUID():String(results.length));await mkdir(path.join(root,'src'),{recursive:true});
 for(const name of ['multi-chat-manager.mjs','multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs']){
  await copyFile(path.join(base,'snapshot',name),path.join(root,'src',name));
  assert.equal(hash(await readFile(path.join(root,'src',name))),manifest[name]);
 }
 await writeFile(path.join(root,'src/status-window.mjs'),'export const createNativeRenderer = options => globalThis.ownedRenderer(options);\n');
 const address=endpointFor(root),ipc=process.platform==='win32'?'\\\\.\\pipe\\atc-standalone-'+randomUUID():path.join(root,'control.sock'),log=path.join(root,'events.jsonl');await writeFile(log,'');

 const result={mode,root,endpoint:address,forced:false,errors:[]};results.push(result);
 const child=spawn(process.execPath,['--import',pathToFileURL(path.join(base,'preloader.mjs')).href,path.join(root,'src/multi-chat-manager.mjs')],{windowsHide:true,env:{...process.env,OWN_CONTROL:ipc,OWN_LOG:log},stdio:mode==='ipc-early-disconnect'?['ignore','pipe','pipe','ipc']:['ignore','pipe','pipe']});
 let exited=false;const exit=new Promise(resolve=>child.once('exit',(code,signal)=>{exited=true;result.exit={code,signal,pid:child.pid};resolve();}));
 child.on('error',error=>result.errors.push({spawn:error.code}));
 let stderr='';child.stderr.on('data',d=>stderr+=d);child.stdout.on('data',()=>{});
 async function until(fn){for(let i=0;i<300;i++){if(await fn())return;await delay(10);}throw Error('fixture barrier deadline');}
 async function request(message){try{return await requestManager(message,{endpoint:address,timeoutMs:500});}catch(error){result.errors.push({op:message.op,error:error.message});return null;}}
 try{
  await until(async()=>{const text=await readFile(log,'utf8');return text.includes('renderer-created')&&text.includes('control-ready');});
  result.before=await request({op:'ping'});assert.deepEqual(result.before,{ok:true});
  // This residency fixture does not measure cross-process wall-clock agreement.
  // Reuse a coherent, previously dated timestamp for both increasing sequences.
  const at=new Date(Date.now()-1000).toISOString();const report={threadId:randomUUID(),instanceId:randomUUID(),sequence:1,startedAt:at,sentAt:at,state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null};
  result.bridgeBefore=await request({op:'bridge',report});assert.deepEqual(result.bridgeBefore,{ok:true});
  if(mode==='ipc-early-disconnect'){
   child.disconnect();await Promise.race([exit,delay(3000).then(()=>{throw Error('cancelled worker did not exit');})]);
   result.after=await request({op:'ping'});assert.equal(result.after,null);result.passed=true;
  }else{
   await control(ipc,mode==='standalone-shown'?'shown':'unconfirmed');
   // Control acknowledgement follows two real child event-loop callbacks.
   result.afterBarrier=await request({op:'ping'});
   result.bridgeAfter=await request({op:'bridge',report:{...report,sequence:2}});
   result.passed=!!result.afterBarrier?.ok&&!!result.bridgeAfter?.ok&&!exited;
   if(result.passed && mode==='standalone-unconfirmed'){
    // The failed display was already reaped. Recover a newly owned renderer
    // before using its real onUserClose callback to shut down the resident.
    const recovering=requestManager({op:'display_confirmed'},{endpoint:address,timeoutMs:3000});
    await until(async()=>(await readFile(log,'utf8')).split('renderer-created').length===3);
    await control(ipc,'shown');
    result.recovered=await recovering;
    assert.deepEqual(result.recovered,{ok:true,display:'shown'});
   }
   if(result.passed)await control(ipc,'close');
   await Promise.race([exit,delay(3000).then(()=>{throw Error('worker did not exit');})]);
  }
 }catch(error){result.fixtureError=error.message;result.passed=false;}
 finally{
  if(!exited){try{await control(ipc,'close');}catch(error){result.errors.push({cleanup:error.code??error.message});}
   await Promise.race([exit,delay(1000)]);if(!exited){result.forced=true;child.kill();await exit;}}
    result.stderr=stderr;result.events=await readFile(log,'utf8');
  if(process.platform!=='win32') {
   await assert.rejects(lstat(ipc),{code:'ENOENT'},'owned control socket released');
   await assert.rejects(lstat(address),{code:'ENOENT'},'owned manager socket released');
  }
  assert.ok(result.events.includes('control-closed'),'owned control server closed normally');
  result.passed=result.passed && result.exit?.code===0 && result.exit?.signal===null && stderr==='';
  if(mode!=='ipc-early-disconnect')result.passed=result.passed && result.events.includes('user-close');
  console.log(JSON.stringify(result));await writeFile(path.join(base,'results.json'),JSON.stringify(results,null,2));
 }
}
for(const name of ['multi-chat-manager.mjs','multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs'])assert.equal(hash(await readFile(path.resolve('src',name))),manifest[name],'live source changed during fixture');
assert.ok(results.every(r=>r.passed&&!r.forced),JSON.stringify(results));
});
