import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,writeFile,unlink,rmdir} from 'node:fs/promises';
import {createManager,requestManager} from '../src/multi-chat-manager.mjs';

const endpoint=()=>process.platform==='win32'?`\\\\.\\pipe\\atc-followup-${randomUUID()}`:path.resolve('.cache',`${randomUUID()}.sock`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){for(let i=0;i<300;i++){if(check())return;await sleep(5);}assert.fail('owned fixture deadline');}
function bridge(){const at=new Date().toISOString();return {threadId:randomUUID(),instanceId:randomUUID(),sequence:1,startedAt:at,sentAt:at,state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null};}

for(const order of ['single-first','display-first'])test(`owned real IPC mixed quota ${order}`,async()=>{
  const address=endpoint(),report=bridge();let options,mainCount=0,singleCount=0,mainRelease,singleRelease;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:3000,
    rendererFactory:async o=>{options=o;mainCount++;return {shown:mainCount===1?Promise.resolve(true):new Promise(r=>mainRelease=r),write(){},async close(){return {cleanupFailed:false};}};},
    singleRendererFactory:async()=>{singleCount++;return {shown:new Promise(r=>singleRelease=r),write(){},async close(){return {cleanupFailed:false};}};}});
  const pending=[],controllers=[];const request=m=>requestManager(m,{endpoint:address,timeoutMs:4500});
  const single=()=>({op:'show_single',threadId:report.threadId,instanceId:report.instanceId,sequence:1,deadline:Date.now()+4000,cleanupReceipt:true});
  const display=()=>({op:'display_confirmed'});
  try{
    await manager.start();options.onClose();await request({op:'bridge',report});
    const first=order==='single-first'?single:display,second=order==='single-first'?display:single;
    for(let i=0;i<12;i++){const c=new AbortController();controllers.push(c);pending.push(requestManager(first(),{endpoint:address,timeoutMs:4500,signal:c.signal}).catch(()=>null));await sleep(8);}
    for(let i=0;i<4;i++)assert.deepEqual(await request(second()),order==='single-first'?{ok:true,display:'unconfirmed'}:{ok:true,shown:false,cleanup:'no_owned'});
    assert.deepEqual(await request({op:'ping'}),{ok:true});
    assert.deepEqual(await request({op:'bridge',report:{...report,sequence:2,sentAt:new Date().toISOString()}}),{ok:true});
    assert.deepEqual(await request({op:'hook',event:{event:'Stop',sessionId:report.threadId,project:'owned',turnId:randomUUID(),at:new Date().toISOString(),toolName:null,toolUseId:null,subagent:false}}),{ok:true});
    assert.equal(mainCount,order==='single-first'?1:2);assert.equal(singleCount,order==='single-first'?1:0);
    // Release two slots by disconnect/cancel, then use the opposite request kind.
    controllers[0].abort();controllers[1].abort();await sleep(80);
    const mixed=request(second());pending.push(mixed);await until(()=>mainRelease&&singleRelease);
    mainRelease(true);singleRelease(true);
    const results=await Promise.all(pending);
    assert.equal(results.filter(r=>r?.display==='shown'||r?.shown===true).length,11);
    assert.equal(mainCount,2);assert.equal(singleCount,1);
    assert.deepEqual(await request({op:'ping'}),{ok:true});
  }finally{mainRelease?.(false);singleRelease?.(false);controllers.forEach(c=>c.abort());await manager.close();await Promise.allSettled(pending);}
});

test('owned mixed waiters release timeout slots without late reconstruction',async()=>{
  const address=endpoint(),report=bridge();let options,count=0,release,closes=0,releaseCleanup,cleanupEntered=false;
  const cleaning=new Promise(r=>releaseCleanup=r);const began=Date.now();
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:500,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){closes++;if(closes===1){cleanupEntered=true;await cleaning;}return {cleanupFailed:false};}};
  },singleRendererFactory:async()=>({shown:new Promise(()=>{}),write(){},async close(){return {cleanupFailed:false};}})});
  const pending=[];const request=m=>requestManager(m,{endpoint:address,timeoutMs:1000});
  try{
    await manager.start();options.onClose();await until(()=>cleanupEntered);await request({op:'bridge',report});
    for(let i=0;i<6;i++){
      pending.push(request({op:'display_confirmed'}));
      await until(()=>manager.snapshot().displayRequest===i+1);
      await sleep(8);
      pending.push(request({op:'show_single',threadId:report.threadId,instanceId:report.instanceId,sequence:1,deadline:Date.now()+650}).catch(()=>null));
      await sleep(8);
    }
    assert.equal(manager.snapshot().displayRequest,6);assert.equal(count,1);
    console.log('MIXED_CONFIRM_ENTRY '+JSON.stringify({accepted:6,count,ms:Date.now()-began,phase:'cleanup'}));releaseCleanup();
    await Promise.all(pending);release?.(true);await sleep(60);
    assert.deepEqual(await request({op:'ping'}),{ok:true});assert.equal(count,2);assert.equal(closes,2);
    assert.equal(manager.getDisplayStatus().available,false);
  }finally{releaseCleanup();release?.(false);await manager.close();await Promise.allSettled(pending);}
});

test('owned real timing original twenty second budget rejects late Shown',async()=>{
  const address=endpoint();let release,count=0,closes=0;
  const manager=createManager({endpoint:address,rendererFactory:async()=>{
    count++;return {shown:new Promise(r=>release=r),write(){},async close(){closes++;return {cleanupFailed:false};}};
  }});
  try{
    const began=Date.now(),starting=manager.start({confirm:true});await until(()=>release);
    await sleep(8250);assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
    assert.deepEqual(await starting,{primary:true,display:'unconfirmed'});
    const elapsed=Date.now()-began;assert.ok(elapsed>=19900&&elapsed<23000,`elapsed ${elapsed}`);
    release(true);await sleep(40);assert.equal(count,1);assert.equal(closes,1);
    assert.equal(manager.getDisplayStatus().available,false);
    assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
  }finally{release?.(false);await manager.close();}
});

test('owned display on active renderer does not retain ownership of cancelled recovery',async()=>{
  const address=endpoint();let options,count=0,release,closes=0;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:500,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){closes++;return {cleanupFailed:false};}};
  }});
  const controller=new AbortController();let pending;
  try{
    await manager.start();assert.deepEqual(await requestManager({op:'display'},{endpoint:address}),{ok:true});
    await sleep(20);options.onClose();
    pending=requestManager({op:'display_confirmed'},{endpoint:address,signal:controller.signal}).catch(()=>null);
    await until(()=>release);controller.abort();await pending;await until(()=>closes===2);
    release(true);await sleep(30);assert.equal(count,2);assert.equal(manager.getDisplayStatus().available,false);
    assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
  }finally{controller.abort();release?.(false);await manager.close();await pending;}
});

test('owned real processes supervisor returns while controlled manager remains resident',async()=>{
  const folder=path.resolve('.cache',`launch-chain-${randomUUID()}`);await mkdir(folder);
  const file=path.join(folder,'worker.mjs'),driver=path.join(folder,'supervisor.mjs'),address=endpoint(),control=endpoint();let child,workerPid,result;
  const managerUrl=new URL('../src/multi-chat-manager.mjs',import.meta.url).href;
  await writeFile(file,`import net from 'node:net';
import {createManager} from ${JSON.stringify(managerUrl)};
const manager=createManager({endpoint:process.env.OWNED_ENDPOINT,rendererFactory:async()=>({shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}})});
const control=net.createServer(socket=>socket.once('data',async()=>{await manager.close();socket.end('stopped');control.close();}));
control.listen(process.env.OWNED_CONTROL);
const result=await manager.start({confirm:true});process.send({display:result.display});
`,{flag:'wx'});
  await writeFile(driver,`import {fork} from 'node:child_process';
import {launchManager} from ${JSON.stringify(new URL('../src/launch-multi-chat-manager.mjs',import.meta.url).href)};
const code=await launchManager({forkWorker:(_file,args,options)=>{const child=fork(${JSON.stringify(file)},args,options);process.send({workerPid:child.pid});return child;}});
process.send({code},()=>process.disconnect());
`,{flag:'wx'});
  const alive=()=>{if(!workerPid)return false;try{process.kill(workerPid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}};
  try{
    child=fork(driver,[],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,OWNED_ENDPOINT:address,OWNED_CONTROL:control}});
    child.on('message',message=>{if(message.workerPid)workerPid=message.workerPid;else result=message.code;});
    await until(()=>child.exitCode!==null);assert.equal(child.exitCode,0);assert.equal(result,0);
    assert.equal(alive(),true);assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
  }finally{
    if(alive()){
      const socket=net.createConnection(control);socket.on('error',()=>{});
      try{await once(socket,'connect');socket.end('stop');socket.resume();await until(()=>!alive());}
      finally{socket.destroy();if(alive())process.kill(workerPid);}
    }
    if(child&&child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
    assert.equal(alive(),false,'owned worker exit confirmed');
    console.log('OWNED_CHAIN_EXIT '+JSON.stringify({supervisorExit:child?.exitCode,workerStopped:!alive()}));
    await unlink(driver);await unlink(file);await rmdir(folder);
  }
});
