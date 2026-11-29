import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {requestManager} from '../src/multi-chat-manager.mjs';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i=0;i<300;i++) { if (check()) return; await delay(5); }
  throw Error('owned barrier deadline');
}

for (const accepted of [false,true,'never']) test(`simulated ACK callback gate with real IPC: accepted=${accepted}`, async()=>{
  const root=path.resolve('.cache/lifecycle-recovery-20261117-task1-a1/display-ack-race-owned',randomUUID());
  await mkdir(root,{recursive:true});
  const original=await readFile(process.env.ATC_ACK_BASELINE ?? 'src/multi-chat-manager.mjs','utf8');
  let source=original.replaceAll('\r\n','\n');
  for (const name of ['multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs','status-window.mjs'])
    source=source.replaceAll(`'./${name}'`,JSON.stringify(pathToFileURL(path.resolve('src',name)).href));
  const marker="socket.end('{\"ok\":true}\\n', ";
  assert.equal(source.split(marker).length,2);
  const key='ackGate'+randomUUID().replaceAll('-','');
  const replaceExact=(before,after)=>{assert.equal(source.split(before).length,2,before);source=source.replace(before,after);};
  replaceExact('await Promise.race([ensureDisplay(false), stopped]);',`const ownedRecovery = ensureDisplay(false); globalThis.${key}.entered({recovery, pendingDisplay, ownedRecovery, inspect:()=>({recovery,pendingDisplay,acks:typeof pendingDisplayAcks==='undefined'?null:pendingDisplayAcks})}); await Promise.race([ownedRecovery, stopped]);`);
  replaceExact('state.display();\n        // v1',`state.display(); globalThis.${key}.legacy({recovery,pendingDisplay});\n        // v1`);
  source=source.replace(marker,`globalThis.${key}(socket, '{"ok":true}\\n', `);
  source=source.replace('displayWaiters--;',`displayWaiters--; queueMicrotask(()=>globalThis.${key}.cancelled({waiters:displayWaiters,aborted:pendingDisplay?.controller.signal.aborted}));`);
  await writeFile(path.join(root,'original.mjs'),original);
  await writeFile(path.join(root,'simulated-manager.mjs'),source);
  console.log('SIMULATED callback scheduling only; original SHA',createHash('sha256').update(original).digest('hex'));
  let releaseAck, ackCallback=false, ackClosed=0, cleanupEntered=false, releaseCleanup, cancellation, entered, legacyIdentity;
  let created=0, shown=0, initial, pendingOptions, releaseShown;
  const sockets=[];
  globalThis[key]=(socket,body,callback)=>{
    if (accepted==='never') {socket.once('close',()=>ackClosed++);socket.destroy();ackCallback=true;return;}
    if (!accepted) {socket.destroy(); callback(Error('simulated unsent ACK')); ackCallback=true; return;}
    socket.end(body,(...args)=>{assert.ok(args[0]==null,'native ACK delivery succeeded');ackCallback=true;releaseAck=()=>{releaseAck=undefined;callback(...args);};});
  };
  globalThis[key].cancelled=value=>{cancellation=value;};
  globalThis[key].entered=value=>{entered=value;};
  globalThis[key].legacy=value=>{legacyIdentity=value;};
  const {createManager}=await import(pathToFileURL(path.join(root,'simulated-manager.mjs')).href);
  const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-ack-${randomUUID()}`:path.resolve('.cache',`ack-${randomUUID()}.sock`);
  const manager=createManager({root,endpoint,lifecycleTimeoutMs:1500,rendererFactory:async options=>{
    created++;
    if(created===1) {initial=options;return {shown:Promise.resolve(true),write(){},close(){cleanupEntered=true;return new Promise(r=>releaseCleanup=r);}};}
    pendingOptions=options;
    return {shown:new Promise(r=>releaseShown=()=>{shown++;r(true);}),write(){},async close(){return {cleanupFailed:false};}};
  }});
  try {
    await manager.start(); initial.onClose(); await until(()=>cleanupEntered);
    const confirmed=net.createConnection(endpoint);sockets.push(confirmed);confirmed.on('error',()=>{});
    await new Promise(r=>confirmed.once('connect',r));confirmed.write('{"op":"display_confirmed"}\n');
    await until(()=>entered);
    assert.ok(entered.recovery);assert.ok(entered.pendingDisplay);
    assert.equal(entered.ownedRecovery,entered.recovery);
    assert.deepEqual(await requestManager({op:'ping'},{endpoint}),{ok:true});
    const legacy=requestManager({op:'display'},{endpoint}).catch(()=>null);
    assert.deepEqual(await legacy,accepted===true?{ok:true}:null);
    await until(()=>ackCallback);
    assert.equal(entered.inspect().recovery,entered.recovery);
    assert.equal(entered.inspect().pendingDisplay,entered.pendingDisplay);
    assert.equal(legacyIdentity.recovery,entered.recovery);
    assert.equal(legacyIdentity.pendingDisplay,entered.pendingDisplay);
    console.log('BARRIER confirmed ensureDisplay returned; legacy shares exact recovery and pendingDisplay');
    console.log('BARRIER ACK',accepted,'callback held',!!releaseAck);
    if(accepted==='never') {
      await until(()=>ackClosed===1);
      assert.equal(entered.inspect().acks,0,'closed unsent socket releases ACK reservation without callback');
      for(let i=0;i<40;i++) {
        assert.equal(await requestManager({op:'display'},{endpoint}).catch(()=>null),null);
        await until(()=>ackClosed===i+2);
        assert.equal(entered.inspect().acks,0,'each close releases exactly once');
      }
      assert.equal(entered.pendingDisplay.controller.signal.aborted,false,'live confirmed owner survives unrelated closes');
      assert.deepEqual(await requestManager({op:'ping'},{endpoint}),{ok:true});
    }
    confirmed.destroy();await until(()=>cancellation);
    assert.equal(cancellation.waiters,0);
    console.log('BARRIER last confirmed finally before callback release',cancellation);
    releaseAck?.();releaseCleanup({cleanupFailed:false});
    await delay(40);
    if(accepted===true) {
      assert.equal(created,2,'accepted legacy request survives last confirmed disconnect');
      assert.equal(pendingOptions.signal.aborted,false);
      releaseShown();await until(()=>manager.getDisplayStatus().available);
      assert.equal(shown,1);await delay(30);assert.equal(created,2,'no duplicate recovery');
    } else {assert.equal(entered.pendingDisplay.controller.signal.aborted,true,'unsent ACK reservation must be released even when callback never arrives');assert.equal(created,1,'unsent ACK cannot start recovery');assert.equal(shown,0);}
    if(accepted==='never') {
      await until(()=>!entered.inspect().recovery);
      const recovering=requestManager({op:'display_confirmed'},{endpoint,timeoutMs:2000});
      await until(()=>created===2);releaseShown();
      assert.deepEqual(await recovering,{ok:true,display:'shown'});
      assert.equal(created,2);assert.equal(shown,1);
      const at=new Date().toISOString();
      assert.deepEqual(await requestManager({op:'bridge',report:{threadId:randomUUID(),instanceId:randomUUID(),sequence:1,startedAt:at,sentAt:at,state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null}},{endpoint}),{ok:true});
      assert.deepEqual(await requestManager({op:'ping'},{endpoint}),{ok:true});
    }
    console.log('RESULT',JSON.stringify({accepted,created,shown,status:manager.getDisplayStatus()}));
  } finally {
    sockets.forEach(s=>s.destroy());releaseAck?.();releaseCleanup?.({cleanupFailed:false});releaseShown?.();
    const cleanup=await manager.close();delete globalThis[key];
    console.log('OWNED CLEANUP',cleanup);assert.deepEqual(cleanup,{cleanupFailed:false});
  }
});
