import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import {createDesktopChatSession} from '../src/desktop-chat-session.mjs';
import {createManager,requestManager} from '../src/multi-chat-manager.mjs';

const refused={ok:false,error:'invalid request'};
async function fixture(t,extra={}) {
 const threadId=randomUUID(),directory=await mkdtemp(path.resolve('.cache/show-clock-'));
 const previous=['nodeRepl','atcDesktop'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]);
 const session=createDesktopChatSession({threadId,transportMode:'inmemory',bridgeIntervalMs:0,
   modeStateDirectory:directory,...extra});
 globalThis.nodeRepl={requestMeta:{threadId}};globalThis.atcDesktop=session;
 t.after(async()=>{await session.close();for(const [k,d]of previous){if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}});
 await session.start();return session;
}

test('controlled clock: real manager rejects 1ms future, same report recovers with real show ACK',async t=>{
 const directory=await mkdtemp(path.resolve('.cache/show-clock-ipc-'));
 const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-clock-${randomUUID()}`:path.join(directory,'ipc.sock');
 let now=Date.now(),created=0;
 const manager=createManager({endpoint,clock:()=>new Date(now),
   rendererFactory:async()=>({shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}}),
   singleWindowOptions:{preferenceDirectory:directory,statusRefreshIntervalMs:0},
   singleRendererFactory:async()=>{created++;return {shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}};}});
 await manager.start();t.after(()=>manager.close());
 const send=(m,o)=>requestManager(m,{endpoint,...o});
 const reports=[],acks=[];let receipt;
 const session=await fixture(t,{bridgeClock:()=>new Date(now),reportBridge:async(report,options)=>{
   if(!options?.signal)return send({op:'bridge',report},options);
   reports.push(report);
   if(reports.length===1)now=Date.parse(report.sentAt)-1;
   const ack=await send({op:'bridge',report},options);acks.push(ack);
   if(reports.length===1){assert.deepEqual(ack,refused);now=Date.parse(report.sentAt);}
   return ack;
 },requestWindow:async(m,o)=>receipt=await send(m,o)});
 assert.deepEqual(await session.showStatusWindow(),{shown:true});
 assert.equal(reports.length,2);assert.strictEqual(reports[0],reports[1]);
 assert.deepEqual(acks,[refused,{ok:true}]);assert.equal(receipt.shown,true);assert.equal(created,1);
 assert.deepEqual(await send({op:'bridge',report:reports[1]}),refused,'accepted sequence cannot replay');
 await new Promise(r=>setTimeout(r,30));assert.equal(created,1,'no automatic reopen');
});

test('controlled clock: heartbeat overtakes wait then new report recovers with same-report real ACK',async t=>{
 const directory=await mkdtemp(path.resolve('.cache/show-clock-combined-'));
 const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-clock-${randomUUID()}`:path.join(directory,'ipc.sock');
 let now=Date.now(),created=0,session,heartbeat;
 const manager=createManager({endpoint,clock:()=>new Date(now),
   rendererFactory:async()=>({shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}}),
   singleWindowOptions:{preferenceDirectory:directory,statusRefreshIntervalMs:0},
   singleRendererFactory:async()=>{created++;return {shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}};}});
 await manager.start();t.after(()=>manager.close());
 const send=(m,o)=>requestManager(m,{endpoint,...o});
 const reports=[],acks=[],snapshots=[];let receipt;
 session=await fixture(t,{bridgeClock:()=>new Date(now),reportBridge:async(report,options)=>{
   if(!options?.signal)return send({op:'bridge',report},options);
   reports.push(report);
   snapshots.push(structuredClone(report));
   if(reports.length<=2)now=Date.parse(report.sentAt)-1;
   const ack=await send({op:'bridge',report},options);acks.push(ack);
   if(reports.length===1){
     assert.deepEqual(ack,refused);
     setTimeout(()=>{now=Date.parse(report.sentAt);heartbeat=session.probeBridge();},0);
   } else if(reports.length===2){assert.deepEqual(ack,refused);now=Date.parse(report.sentAt);}
   return ack;
 },requestWindow:async(m,o)=>{assert.deepEqual(acks,[refused,refused,{ok:true}]);receipt=m;return send(m,o);}});
 assert.deepEqual(await session.showStatusWindow(),{shown:true});
 await heartbeat;
 assert.equal(reports.length,3);assert.ok(reports[1].sequence>reports[0].sequence);
 assert.strictEqual(reports[1],reports[2]);assert.equal(receipt.sequence,reports[1].sequence);
 assert.deepEqual(snapshots[1],snapshots[2],'retry preserves timestamp and all content');
 assert.deepEqual(acks,[refused,refused,{ok:true}]);assert.equal(created,1);
 assert.deepEqual(await send({op:'bridge',report:reports[2]}),refused);
});

for(const outcome of ['refused','malformed','close','reference','root','heartbeat'])
test('controlled clock: combined recovery fails safely on '+outcome,async t=>{
 const reports=[];let session,displays=0;
 session=await fixture(t,{reportBridge:(report,options)=>{
   if(!options?.signal)return {ok:true};
   reports.push(report);
   if(reports.length===1){setTimeout(()=>void session.probeBridge(),0);return refused;}
   if(reports.length===2){
     if(outcome==='malformed')return {...refused,extra:true};
     if(outcome!=='refused')setTimeout(()=>{
       if(outcome==='close')void session.close();
       else if(outcome==='reference')globalThis.atcDesktop={};
       else if(outcome==='root')globalThis.nodeRepl.requestMeta.threadId=randomUUID();
       else void session.probeBridge();
     },0);
   }
   return refused;
 },requestWindow:()=>{displays++;return {ok:true,shown:true};}});
 assert.deepEqual(await session.showStatusWindow().catch(error=>{
   assert.ok(['close','reference','root'].includes(outcome));
   assert.equal(error.code,'DESKTOP_SHOW_FAILED');return {shown:false};
 }),{shown:false});
 assert.equal(reports.length,outcome==='refused'?3:2);
 if(outcome==='refused')assert.strictEqual(reports[1],reports[2]);
 assert.equal(displays,0);
});

for(const ack of [refused,{ok:false,error:'other'},{...refused,extra:true},{ok:true,extra:true},null])
test('controlled clock: rejection is bounded and exact '+JSON.stringify(ack),async t=>{
 let calls=0,shown=0;
 const session=await fixture(t,{reportBridge:(_r,o)=>{if(o?.signal)calls++;return o?.signal?ack:{ok:true};},
   requestWindow:()=>{shown++;return {ok:true,shown:true};}});
 assert.deepEqual(await session.showStatusWindow(),{shown:false});
 assert.equal(calls,ack===refused?2:1);assert.equal(shown,0);
 await new Promise(r=>setTimeout(r,30));assert.equal(shown,0);
});

for(const change of ['close','reference','root'])test('controlled clock: retry wait fenced by '+change,async t=>{
 let calls=0,shown=0;
 const session=await fixture(t,{reportBridge:(_r,o)=>{
   if(!o?.signal)return {ok:true};calls++;
   setTimeout(()=>{if(change==='close')void session.close();else if(change==='root')globalThis.nodeRepl.requestMeta.threadId=randomUUID();else globalThis.atcDesktop={};},0);
   return refused;
 },requestWindow:()=>{shown++;return {ok:true,shown:true};}});
 assert.notEqual((await session.showStatusWindow().catch(()=>({shown:false}))).shown,true);
 assert.equal(calls,1);assert.equal(shown,0);
});

for(const persistent of [false,true])test('controlled clock: heartbeat during wait needs bounded new ACK '+persistent,async t=>{
 const reports=[];let requested,session;
 session=await fixture(t,{reportBridge:(r,o)=>{
   if(!o?.signal)return {ok:true};
   reports.push(r);
   if(reports.length===1){setTimeout(()=>void session.probeBridge(),0);return refused;}
   if(persistent){void session.probeBridge();return refused;}
   return {ok:true};
 },requestWindow:m=>{requested=m;return {ok:true,shown:true};}});
 assert.deepEqual(await session.showStatusWindow(),{shown:!persistent});
 assert.equal(reports.length,2);assert.ok(reports[1].sequence>reports[0].sequence);
 if(!persistent)assert.equal(requested.sequence,reports[1].sequence);else assert.equal(requested,undefined);
});

test('controlled clock: original deadline expires during retry wait',async t=>{
 let calls=0,displays=0;
 const session=await fixture(t,{reportBridge:(_r,o)=>{
   if(!o?.signal)return {ok:true};calls++;
   setImmediate(()=>t.mock.timers.tick(20000));return refused;
 },requestWindow:()=>{displays++;return {ok:true,shown:true};}});
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
 try {
   assert.deepEqual(await session.showStatusWindow(),{shown:false});
   assert.equal(calls,1);assert.equal(displays,0);
 } finally {t.mock.timers.reset();}
});
