import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {createDesktopChatSession} from '../src/desktop-chat-session.mjs';
import {createManager,requestManager} from '../src/multi-chat-manager.mjs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
const id='00000000-0000-4000-8000-000000000021';
const other='00000000-0000-4000-8000-000000000022';
const delay=ms=>new Promise(r=>setTimeout(r,ms));

test('controlled adapter: bounded close destroys owned deadline timer',async t=>{
 const original=setTimeout,deadlines=[];
 let release;
 const s=await fixture(t,{reportBridge:()=>({ok:true}),requestWindow:()=>new Promise(r=>release=r)});
 await s.start();
 globalThis.setTimeout=(callback,ms,...args)=>{const timer=original(callback,ms,...args);if(ms>10000&&String(callback).includes('entry.expire()'))deadlines.push(timer);return timer;};
 try {
   const opening=s.showStatusWindow().catch(()=>({shown:false}));
   for(let i=0;i<100&&!release;i++)await delay(5);
   assert.ok(release);
   const result=await s.close();
   assert.deepEqual(result,{cleanupFailed:true});
   assert.ok(deadlines.length>0);
   assert.equal(deadlines.every(timer=>timer._destroyed),true,'close must cancel every owned deadline timer');
   await opening;
 } finally {globalThis.setTimeout=original;release?.({ok:true,shown:false,cleanup:'no_owned'});await s.close();}
});

for(const order of ['old-first','new-first'])for(const late of ['unconfirmed','invalid','timeout','no_owned'])
test('controlled adapter: bounded delayed receipt '+order+' '+late,async t=>{
 const releases=[];
 const s=await fixture(t,{reportBridge:()=>({ok:true}),requestWindow:()=>new Promise(r=>releases.push(r))});
 await s.start();
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
 const turn=()=>new Promise(r=>setImmediate(r));
 try {
   const first=s.showStatusWindow();
   for(let i=0;i<100&&!releases[0];i++)await turn();assert.ok(releases[0]);
   t.mock.timers.tick(20000);assert.deepEqual(await first,{shown:false});
   const second=s.showStatusWindow();
   for(let i=0;i<100&&!releases[1];i++)await turn();assert.ok(releases[1]);
   const old=()=>{if(late!=='timeout')releases[0](late==='invalid'?{ok:true,unexpected:true}:{ok:true,shown:false,cleanup:late});};
   const next=()=>releases[1]({ok:true,shown:false,cleanup:'no_owned'});
   if(order==='old-first'){old();await turn();next();}else{next();await turn();old();}
   assert.deepEqual(await second,{shown:false});
   const closing=s.close();await turn();t.mock.timers.tick(4500);
   assert.deepEqual(await closing,{cleanupFailed:true});
   console.log('CONTROLLED_DELAY_ORDER '+JSON.stringify({order,late,requests:releases.length,cleanupFailed:true}));
 } finally {releases.forEach(r=>r({ok:true,shown:false,cleanup:'no_owned'}));t.mock.timers.reset();}
});

test('controlled adapter: settled receipt history does not consume pending capacity',async t=>{
 let requests=0;
 const s=await fixture(t,{reportBridge:()=>({ok:true}),requestWindow:async()=>{
   requests++;return {ok:true,shown:false,cleanup:'no_owned'};
 }});
 for(let i=0;i<80;i++)assert.deepEqual(await s.showStatusWindow(),{shown:false});
 assert.equal(requests,80);assert.deepEqual(await s.close(),{cleanupFailed:false});
});

test('controlled adapter: pending cap refuses additional work and settlement releases slots',async t=>{
 const releases=[];
 const s=await fixture(t,{reportBridge:()=>({ok:true}),requestWindow:()=>new Promise(r=>releases.push(r))});
 await s.start();t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
 const turn=()=>new Promise(r=>setImmediate(r));
 try {
   for(let i=0;i<16;i++){
     const opening=s.showStatusWindow();
     for(let j=0;j<100&&releases.length<=i;j++)await turn();
     assert.equal(releases.length,i+1);t.mock.timers.tick(20000);
     assert.deepEqual(await opening,{shown:false});
   }
   const refused=s.showStatusWindow().catch(()=>({shown:false}));await turn();await turn();
   assert.equal(releases.length,16);assert.deepEqual(await refused,{shown:false});
   releases[0]({ok:true,shown:false,cleanup:'no_owned'});await turn();
   const opening=s.showStatusWindow();
   for(let j=0;j<100&&releases.length<17;j++)await turn();assert.equal(releases.length,17);
   releases[16]({ok:true,shown:false,cleanup:'no_owned'});assert.deepEqual(await opening,{shown:false});
   assert.deepEqual(await s.close(),{cleanupFailed:true});
 }finally{releases.forEach(r=>r({ok:true,shown:false,cleanup:'no_owned'}));t.mock.timers.reset();}
});
async function fixture(t,extra={}) {
 const prior=['nodeRepl','atcDesktop'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]);
 await mkdir(new URL('../.cache/',import.meta.url),{recursive:true});
 const directory=await mkdtemp(new URL('../.cache/task2-memory-',import.meta.url));
 const s=createDesktopChatSession({threadId:id,transportMode:'inmemory',bridgeIntervalMs:0,
   modeStateDirectory:directory,reportBridge:()=>{},...extra});
 globalThis.nodeRepl={requestMeta:{threadId:id}};globalThis.atcDesktop=s;
 t.after(async()=>{await s.close();for(const [k,d] of prior){if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}});
 return s;
}
for(const ack of [undefined,{ok:false},{ok:true,extra:true}]) test('refusal: show awaits exact bridge ACK '+JSON.stringify(ack),async t=>{
 let reports=0,displays=0;
 const s=await fixture(t,{reportBridge:()=>{reports++;return ack;},requestWindow:async()=>{displays++;return {ok:true,shown:true};}});
 await s.start();const before=reports;
 assert.deepEqual(await s.showStatusWindow(),{shown:false});
 assert.ok(reports>before,'show publishes a new report');assert.equal(displays,0);
 assert.equal((await s.call('list_capabilities',{})).isError,false);
});
for(const change of ['root','reference','close']) test('refusal: pending bridge ACK cancelled by '+change,async t=>{
 let pending=false,aborted=false,displays=0;
 const s=await fixture(t,{reportBridge:(_r,options)=>{
   if(!options?.signal)return {ok:true};pending=true;
   options.signal.addEventListener('abort',()=>{aborted=true;},{once:true});return new Promise(()=>{});
 },requestWindow:async()=>{displays++;return {ok:true,shown:true};}});
 await s.start();let settled=false;
 const showing=s.showStatusWindow().then(v=>({value:v}),e=>({error:e})).finally(()=>{settled=true;});
 for(let i=0;i<50&&!pending&&!settled;i++)await delay(5);
 assert.equal(pending,true,'actual show-time bridge exchange reached');
 if(change==='root')globalThis.nodeRepl.requestMeta.threadId=other;
 else if(change==='reference')globalThis.atcDesktop={replacement:true};else await s.close();
 const result=await showing;
 assert.notEqual(result.value?.shown,true);assert.equal(aborted,true);assert.equal(displays,0);
});

async function integrated(t,extra={}) {
 const directory=await mkdtemp(new URL('../.cache/task2-integrated-',import.meta.url));
 const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-task2-memory-${randomUUID()}`:path.join(directory,'ipc.sock');
 console.log('OWNED_ENDPOINT '+endpoint);
 const renderers=[];
 const manager=createManager({endpoint,singleWindowOptions:{preferenceDirectory:directory,statusRefreshIntervalMs:0},
   rendererFactory:async()=>({shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}}),
   singleRendererFactory:async options=>{const r={...options,shown:Promise.resolve(true),writes:[],closed:0,
     write(v){this.writes.push(v);},async close(){this.closed++;return {cleanupFailed:false};}};renderers.push(r);return r;},...extra});
 await manager.start();t.after(()=>manager.close());
 return {endpoint,manager,renderers,send:(message,options)=>requestManager(message,{endpoint,...options})};
}

for(const mode of ['confirmed','failed','unknown','rejected'])test('initial failed Shown SDK receipt '+mode,async t=>{
 const f=await integrated(t,{singleRendererFactory:async()=>{
   if(mode==='rejected')throw Error('OWNED_FACTORY_REJECTION');
   return {shown:Promise.resolve(false),write(){},
   async close(){return mode==='unknown'?undefined:{cleanupFailed:mode==='failed'};}};}});
 let receipt;
 const s=await fixture(t,{reportBridge:(r,o)=>f.send({op:'bridge',report:r},o),requestWindow:async(m,o)=>receipt=await f.send(m,o)});
 await s.start();assert.deepEqual(await s.showStatusWindow(),{shown:false});
 const result=await s.close();
 console.log('INITIAL_SDK '+mode+' '+JSON.stringify({receipt,result}));
 assert.equal(receipt.cleanup,mode==='rejected'?'no_owned':mode==='confirmed'?'confirmed':'unconfirmed');
 assert.deepEqual(result,{cleanupFailed:mode==='failed'||mode==='unknown'});
});

for(const mode of ['confirmed','failed','unknown','hung'])test('cleanup ACK SDK IPC '+mode,async t=>{
 let entered=false,release,releasing=false,closed=0,created=0;
 const f=await integrated(t,{singleRendererFactory:async()=>{
   entered=true;created++;return {shown:new Promise(()=>{}),write(){},close(){closed++;
     if(mode==='hung'&&!releasing)return new Promise(r=>release=r);
     return Promise.resolve(mode==='unknown'?undefined:{cleanupFailed:mode!=='confirmed'});}};
 }});
 const s=await fixture(t,{reportBridge:(r,o)=>f.send({op:'bridge',report:r},o),requestWindow:async(m,o)=>{
   const result=await f.send(m,o);console.log('CLEANUP_RECEIPT '+mode+' '+JSON.stringify(result));return result;
 }});
 try {
   await s.start();const opening=s.showStatusWindow().catch(()=>({shown:false}));
   while(!entered)await delay(2);
   const began=Date.now(),result=await s.close();
   console.log('SESSION_CLOSE '+mode+' '+JSON.stringify(result)+' elapsed='+ (Date.now()-began));
   assert.deepEqual(result,{cleanupFailed:mode!=='confirmed'});
   assert.ok(Date.now()-began<5000);assert.equal(closed,1);
   assert.deepEqual(await opening,{shown:false});
   if(mode!=='confirmed') {
     const at=new Date().toISOString(),instanceId=randomUUID();
     await f.send({op:'bridge',report:{threadId:id,instanceId,sequence:1,startedAt:at,sentAt:at,
       state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null}});
     const retry=await f.send({op:'show_single',threadId:id,instanceId,sequence:1,deadline:Date.now()+150});
     assert.equal(retry.shown,false);assert.equal(created,1,'unconfirmed owned renderer remains fenced');
   }
 }finally {releasing=true;release?.({cleanupFailed:true});await f.manager.close();}
});

test('cleanup ACK SDK IPC waits for explicit owned close confirmation',async t=>{
 let entered=false,release,closeEntered=false;
 const f=await integrated(t,{singleRendererFactory:async()=>{entered=true;return {
   shown:new Promise(()=>{}),write(){},close(){closeEntered=true;return new Promise(r=>release=r);}};}});
 const s=await fixture(t,{reportBridge:(r,o)=>f.send({op:'bridge',report:r},o),requestWindow:f.send});
 try {
   await s.start();const opening=s.showStatusWindow().catch(()=>({shown:false}));while(!entered)await delay(2);
   let settled=false;const closing=s.close().then(r=>{settled=true;return r;});
   while(!closeEntered)await delay(2);await delay(20);
   assert.equal(settled,false,'cancellation delivery cannot confirm child cleanup');
   release({cleanupFailed:false});
   console.log('DELAYED_SESSION_CLOSE '+JSON.stringify(await closing));
   assert.deepEqual(await closing,{cleanupFailed:false});await opening;
 }finally {release?.({cleanupFailed:false});await f.manager.close();}
});

for(const change of ['close','root','reference'])for(const displayed of [false,true])test('cleanup ACK SDK IPC preserves other caller '+(displayed?'displayed':'pending')+' '+change,async t=>{
 let entered=false,release,closes=0;
 const f=await integrated(t,{singleRendererFactory:async()=>{entered=true;return {
   shown:displayed?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){closes++;return {cleanupFailed:false};}};}});
 const s=await fixture(t,{reportBridge:(r,o)=>f.send({op:'bridge',report:r},o),requestWindow:f.send});
 try {
   await s.start();const at=new Date().toISOString(),instanceId=randomUUID();
   await f.send({op:'bridge',report:{threadId:id,instanceId,sequence:1,startedAt:at,sentAt:at,
     state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null}});
   const second=f.send({op:'show_single',threadId:id,instanceId,sequence:1,deadline:Date.now()+2000});
   while(!entered)await delay(2);
   if(displayed)assert.equal((await second).shown,true);
   const opening=s.showStatusWindow().catch(()=>({shown:false}));
   await delay(30);
   if(change==='root')globalThis.nodeRepl.requestMeta.threadId=other;
   if(change==='reference')globalThis.atcDesktop={replacement:true};
   const result=await s.close();
   console.log('SHARED_SESSION_CLOSE '+displayed+' '+change+' '+JSON.stringify(result));
   assert.deepEqual(result,{cleanupFailed:false});assert.equal(closes,0);
   release?.(true);assert.equal((await second).shown,true);await opening;
 }finally {release?.(true);await f.manager.close();}
});

test('SDK/IPC integration: rejected reordered show report retries a NEW ACK within original budget',async t=>{
 const f=await integrated(t);let release,entered,held=false;
 const ready=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const deliveries=[];let requested;
 const s=await fixture(t,{reportBridge:async(r,options)=>{
   if(options?.signal&&!held){held=true;entered();await gate;}
   const ack=await f.send({op:'bridge',report:r},options);deliveries.push({sequence:r.sequence,ok:ack.ok,show:!!options?.signal});return ack;
 },requestWindow:async(message,options)=>{requested=message;return f.send(message,options);}});
 await s.start();const opening=s.showStatusWindow();await ready;
 await s.probeBridge();await delay(15);release();
 assert.deepEqual(await opening,{shown:true});
 assert.ok(deliveries.some(r=>r.show&&!r.ok),'real parser/state rejects reordered old sequence');
 const accepted=deliveries.filter(r=>r.show&&r.ok);assert.equal(accepted.length,1);
 assert.equal(requested.sequence,accepted[0].sequence);
 assert.equal(f.renderers.length,1);assert.equal(f.renderers[0].writes.at(-1).bridge.state,'responsive');
 assert.equal(f.renderers[0].writes.at(-1).observer.state,'unconnected');
 assert.deepEqual(await s.showStatusWindow(),{shown:true});assert.equal(f.renderers.length,1);
});

for(const changed of ['root','reference','close'])test('SDK/IPC integration: '+changed+' aborts unconfirmed renderer, no late Shown',async t=>{
 let release,options,closed=0;
 const f=await integrated(t,{singleRendererFactory:async input=>{
   options=input;return new Promise(r=>{release=r;});
 }});
 const s=await fixture(t,{reportBridge:(r,o)=>f.send({op:'bridge',report:r},o),requestWindow:f.send});await s.start();
 const opening=s.showStatusWindow().catch(()=>({shown:false}));
 while(!options)await delay(2);
 if(changed==='root')globalThis.nodeRepl.requestMeta.threadId=other;
 else if(changed==='reference')globalThis.atcDesktop={replacement:true};else await s.close();
 assert.deepEqual(await opening,{shown:false});
 assert.equal(options.signal.aborted,true,'server must fence its renderer before caller returns failure');
 for(let i=0;i<50&&!options.signal.aborted;i++)await delay(2);
 assert.equal(options.signal.aborted,true,'caller socket cancellation traverses manager and window session');
 release({shown:Promise.resolve(true),write(){assert.fail('late renderer cannot write');},async close(){closed++;return {cleanupFailed:false};}});
 for(let i=0;i<50&&!closed;i++)await delay(2);assert.equal(closed,1);
 assert.deepEqual(await f.send({op:'ping'}),{ok:true});
});

for(const kind of ['missing','legacy'])test('SDK/IPC integration: '+kind+' manager returns false and all six tools survive',async t=>{
 const directory=await mkdtemp(new URL('../.cache/task2-legacy-',import.meta.url));
 const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-task2-old-${randomUUID()}`:path.join(directory,'ipc.sock');
 console.log('OWNED_ENDPOINT '+endpoint);
 const ops=[];let server;
 if(kind==='legacy'){
   server=net.createServer(socket=>{let data='';socket.on('data',chunk=>{data+=chunk;if(!data.endsWith('\n'))return;
     const message=JSON.parse(data);ops.push(message.op);
     socket.end(JSON.stringify(message.op==='bridge'?{ok:true}:{ok:false,error:'invalid request'})+'\n');});socket.on('error',()=>{});});
   await new Promise(r=>server.listen(endpoint,r));t.after(()=>new Promise(r=>server.close(r)));
 }
 const send=(message,o)=>requestManager(message,{endpoint,...o});
 const s=await fixture(t,{reportBridge:(r,o)=>send({op:'bridge',report:r},o),requestWindow:send});
 assert.deepEqual(await s.showStatusWindow(),{shown:false});
 const call=async(name,args)=>{const r=await s.call(name,args);assert.equal(r.isError,false,name);return r.structuredContent;};
 await call('list_capabilities',{});await call('refresh_capabilities',{capabilities:[]});
 const c=await call('compare_capabilities',{taskType:'file_read',candidates:[{capabilityId:'local_cli',availability:'ready'}]});
 const selection=await call('select_capability',{comparisonId:c.comparisonId,candidateId:c.candidates[0].candidateId,reason:'user_requested'});
 const selectionId=selection.selection.selectionId;
 await call('report_task_status',{selectionId,state:'running',reason:'none'});
 await call('report_capability_use',{selectionId,actualCapabilityId:'local_cli',outcome:'succeeded'});
 if(kind==='legacy')assert.ok(ops.includes('show_single'));
 const result=await s.close();console.log('NO_OWNED_SESSION_CLOSE '+kind+' '+JSON.stringify(result));
 assert.deepEqual(result,{cleanupFailed:false});
});

test('absolute budget: bridge ACK plus IPC share exactly 20 seconds; no late request after expiry',async t=>{
 let release,ackSignal,displaySignal,requested,displays=0;
 const s=await fixture(t,{reportBridge:(_r,o)=>{
   if(!o?.signal)return {ok:true};ackSignal=o.signal;return new Promise(r=>release=r);
 },requestWindow:async(message,o)=>{displays++;requested=message;displaySignal=o.signal;return new Promise(()=>{});}});
 await s.start();
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
 const entry=Date.now();
 const opening=s.showStatusWindow();
 const turn=()=>new Promise(r=>setImmediate(r));
 for(let i=0;i<50&&!release;i++)await turn();assert.ok(release);
 t.mock.timers.tick(12500);release({ok:true});
 for(let i=0;i<50&&!requested;i++)await turn();assert.ok(requested);
 assert.equal(requested.deadline,entry+20000);assert.equal(ackSignal.aborted,false);
 t.mock.timers.tick(7499);await turn();assert.equal(displaySignal.aborted,false);
 t.mock.timers.tick(1);assert.deepEqual(await opening,{shown:false});
 assert.equal(displaySignal.aborted,true);assert.equal(displays,1);
 t.mock.timers.reset();
 assert.equal((await s.call('list_capabilities',{})).isError,false);
});

test('absolute budget: unresolved bridge ACK expires without ever sending display',async t=>{
 let entered=false,signal,displays=0;
 const s=await fixture(t,{reportBridge:(_r,o)=>{if(!o?.signal)return {ok:true};entered=true;signal=o.signal;return new Promise(()=>{});},
   requestWindow:async()=>{displays++;return {ok:true,shown:true};}});
 await s.start();t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
 const opening=s.showStatusWindow();for(let i=0;i<50&&!entered;i++)await new Promise(r=>setImmediate(r));
 assert.equal(entered,true);t.mock.timers.tick(20000);
 assert.deepEqual(await opening,{shown:false});assert.equal(signal.aborted,true);assert.equal(displays,0);
 t.mock.timers.reset();
});

test('absolute budget begins before lazy SDK startup, not after it',async t=>{
 const {Client}=await import('@modelcontextprotocol/sdk-v1/client/index.js');
 const original=Client.prototype.connect;let release,entered=false,message,remaining;
 const gate=new Promise(r=>release=r);
 t.mock.method(Client.prototype,'connect',async function(...args){
   const value=await original.apply(this,args);entered=true;await gate;return value;
 });
 const s=await fixture(t,{reportBridge:()=>({ok:true}),requestWindow:async(m,o)=>{
   message=m;remaining=o.timeoutMs;return {ok:true,shown:false};
 }});
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
 const entry=Date.now(),opening=s.showStatusWindow();
 for(let i=0;i<50&&!entered;i++)await new Promise(r=>setImmediate(r));assert.equal(entered,true);
 t.mock.timers.tick(5000);release();assert.deepEqual(await opening,{shown:false});
 assert.equal(message.deadline,entry+20000);assert.equal(remaining,15000);
 t.mock.timers.reset();
});

for(const mode of ['failed','unknown','confirmed','never-owned','missing-manager'])test('sticky cleanup survives second explicit show '+mode,async t=>{
 let created=0;
 const f=await integrated(t,{singleRendererFactory:async()=>{
   created++;if(mode==='never-owned')throw Error('controlled refusal');
   return {shown:Promise.resolve(false),write(){},async close(){return mode==='unknown'?undefined:{cleanupFailed:mode==='failed'};}};
 }});
 if(mode==='missing-manager')await f.manager.close();
 const receipts=[];
 const s=await fixture(t,{reportBridge:(r,o)=>f.send({op:'bridge',report:r},o),requestWindow:async(m,o)=>{
   const receipt=await f.send(m,o);receipts.push(receipt);return receipt;
 }});
 await s.start();
 assert.deepEqual(await s.showStatusWindow(),{shown:false});
 assert.deepEqual(await s.showStatusWindow(),{shown:false});
 const result=await s.close();console.log('STICKY '+JSON.stringify({mode,receipts,result,created}));
 if(mode==='failed'||mode==='unknown'){
   assert.equal(receipts[0].cleanup,'unconfirmed');assert.equal(receipts[1].cleanup,'no_owned');
 }
 assert.deepEqual(result,{cleanupFailed:mode==='failed'||mode==='unknown'});
});

test('single adoption: four real SDK calls seed and update the owned native controller', async t => {
 const f = await integrated(t);
 let delivery = Promise.resolve();
 let corruptAdoption = false;
 const observed = [];
 const s = await fixture(t, {
   reportBridge: (report, options, adoption) =>
     delivery = delivery.catch(() => {}).then(async () => {
       const display = adoption && (corruptAdoption
         ? {...adoption, card:{...adoption.card, raw:'rejected field'}} : adoption);
       const ack = await f.send({op:'bridge', report, ...(display ? {adoption:display} : {})}, options);
       if (corruptAdoption) observed.push({report, display, ack});
       return ack;
     }),
   requestWindow: f.send
 });
 const call = async (name, args) => {
   const result = await s.call(name, args);
   assert.equal(result.isError, false, name);
   return result.structuredContent;
 };
 const waitFor = async predicate => {
   for (let i = 0; i < 100 && !predicate(); i++) await delay(5);
   assert.ok(predicate(), 'expected current display card');
 };
 await s.start();
 const comparison = await call('compare_capabilities', {taskType:'file_read', candidates:[
   {capabilityId:'local_cli', availability:'ready'},
   {capabilityId:'remote_desktop_commander', availability:'ready'}
 ]});
 const {selection} = await call('select_capability', {
   comparisonId:comparison.comparisonId, candidateId:comparison.candidates[1].candidateId,
   reason:'user_requested'
 });
 await call('report_task_status', {
   selectionId:selection.selectionId, state:'running', reason:'none', taskLabel:'隔离验收任务'
 });
 assert.equal(f.renderers.length, 0);
 assert.deepEqual(await s.showStatusWindow(), {shown:true});
 const first = f.renderers[0];
 assert.equal(first.writes[0].current?.taskLabel, '隔离验收任务');
 assert.equal(first.writes[0].current.state, 'running');
 assert.equal(first.writes[0].current.reason, 'none');
 const {report: adoptionReport} = await call('report_capability_use', {
   selectionId:selection.selectionId, actualCapabilityId:'local_cli',
   outcome:'succeeded', quality:'meets_requirement'
 });
 await waitFor(() => first.writes.at(-1)?.current?.state === 'succeeded');
 assert.deepEqual(first.writes.at(-1).current, {
   taskLabel:'隔离验收任务', selectedCapabilityId:'remote_desktop_commander',
   selectedCapabilityName:'Remote Desktop Commander', actualCapabilityId:'local_cli',
   actualCapabilityName:'本地 CLI', state:'succeeded', reason:'unknown',
   quality:'meets_requirement', matchesSelection:false
 });
 assert.equal(first.writes.at(-1).history.length, 0);
 await call('report_capability_use', {selectionId:selection.selectionId,
   feedback:{reportId:adoptionReport.reportId, verdict:'does_not_meet'}});
 await waitFor(() => first.writes.at(-1)?.current?.userVerdict === 'does_not_meet');
 assert.equal(first.writes.at(-1).current.quality, 'meets_requirement');
 const savedCard = first.writes.at(-1).current;
 corruptAdoption = true;
 await s.probeBridge();
 await waitFor(() => observed.some(entry => entry.ack.ok));
 const fallback = observed.find(entry => entry.ack.ok);
 assert.equal(fallback.display, undefined);
 assert.ok(observed.some(entry => entry.display && !entry.ack.ok &&
   entry.report.sequence === fallback.report.sequence));
 assert.deepEqual(first.writes.at(-1).current, savedCard, 'a newer manager never stores the rejected card');
 corruptAdoption = false;
 first.onUserClose();
 await s.probeBridge();
 assert.equal(f.renderers.length, 1);
 assert.deepEqual(await s.showStatusWindow(), {shown:true});
 assert.equal(f.renderers[1].writes[0].current.state, 'succeeded');
});

test('single adoption: rejects malformed, stale and reordered cards and fences the exact live instance', async t => {
 let now = new Date();
 const f = await integrated(t, {
   clock:() => now, singleWindowOptions:{
     preferenceDirectory:await mkdtemp(new URL('../.cache/task2-adoption-', import.meta.url)),
     statusRefreshIntervalMs:5
   }
 });
 const start = now.toISOString();
 const old = randomUUID();
 const next = randomUUID();
 const otherInstance = randomUUID();
 const bridge = (threadId, instanceId, sequence, adoption, state = 'unverified') => ({
   op:'bridge', report:{threadId, instanceId, sequence, startedAt:start, sentAt:now.toISOString(),
     state, lastConfirmedAt:null, referenceState:'unverified', lastReferenceAt:null},
   ...(adoption ? {adoption} : {})
 });
 const card = {
   taskLabel:'First thread', selectedCapabilityId:'local_cli', selectedCapabilityName:'Local CLI',
   actualCapabilityId:null, actualCapabilityName:null, state:'running', reason:'none',
   quality:'not_assessed', matchesSelection:null
 };
 const first = {updatedAt:start, revision:1, card};
 const bad = {ok:false, error:'invalid request'};
 const ok = {ok:true};
 const shown = {ok:true, shown:true};
 const show = (threadId, instanceId, sequence) =>
   f.send({op:'show_single', threadId, instanceId, sequence, deadline:Date.now() + 2000});
 for (const invalid of [
   {...first, card:{...card, candidates:[]}},
   {...first, card:{...card, state:['running']}},
   {...first, card:{...card, taskLabel:'x'.repeat(81)}},
   {...first, card:{...card, matchesSelection:true}},
   {...first, updatedAt:new Date(+now+1).toISOString()}
 ]) assert.deepEqual(await f.send(bridge(id, old, 1, invalid)), bad);
 assert.equal(f.renderers.length, 0);
 assert.deepEqual(await f.send(bridge(id, old, 1, first)), ok);
 const revised = {...first, revision:2, card:{...card, taskLabel:'Revised first thread'}};
 assert.deepEqual(await f.send(bridge(id, old, 3, revised)), ok);
 assert.deepEqual(await f.send(bridge(id, old, 2, first)), bad);
 assert.deepEqual(await f.send(bridge(id, old, 4, first)), bad);
 assert.deepEqual(await f.send(bridge(id, old, 4, {...revised, card})), bad);
 assert.deepEqual(await show(other, old, 3), {ok:true, shown:false});
 assert.deepEqual(await show(id, old, 3), shown);
 const original = f.renderers[0];
 const current = () => original.writes.at(-1).current;
 assert.equal(current().taskLabel, 'Revised first thread');

 const otherCard = {...first, card:{...card, taskLabel:'Other thread'}};
 assert.deepEqual(await f.send(bridge(other, otherInstance, 1, otherCard)), ok);
 assert.deepEqual(await show(other, otherInstance, 1), shown);
 assert.equal(f.renderers[1].writes[0].current.taskLabel, 'Other thread');
 assert.equal(current().taskLabel, 'Revised first thread');
 const nextCard = {...first, card:{...card, taskLabel:'Next instance'}};
 assert.deepEqual(await f.send(bridge(id, next, 1, nextCard)), ok);
 assert.equal(current(), null, 'ambiguous thread suppresses Agent display');
 assert.deepEqual(await f.send(bridge(id, old, 4, undefined, 'ended')), ok);
 assert.deepEqual(await f.send(bridge(id, old, 5, revised)), bad);
 assert.equal(current(), null, 'new instance cannot take over the prior controller binding by sending updates');
 assert.deepEqual(await show(id, next, 1), shown);
 assert.equal(current().taskLabel, 'Next instance');
 assert.equal(f.renderers.length, 2, 'explicit show can rebind the existing visible controller');

 now = new Date(+now + 15000);
 for (let i = 0; i < 100 && current(); i++) await delay(5);
 assert.equal(current(), null, 'bridge lease expiry alone clears the visible card');
 now = new Date(Date.parse(start) + 299999);
 assert.deepEqual(await f.send(bridge(id, next, 2)), ok);
 assert.equal(current().taskLabel, 'Next instance', 'the current card has a separate bounded lifetime');
 now = new Date(+now + 1);
 for (let i = 0; i < 100 && current(); i++) await delay(5);
 assert.equal(current(), null, 'the card expires even while the bridge remains live');
 assert.deepEqual(await f.send(bridge(id, next, 3, nextCard)), bad, 'expired card cannot be retried on a fresh report');
 assert.deepEqual(await f.send(bridge(id, next, 3)), ok);
 assert.equal(current(), null, 'fresh bridge alone cannot revive an expired card');
 const {snapshot} = await f.send({op:'snapshot'});
 assert.equal(snapshot.kind, 'multi_chat');
 assert.doesNotMatch(JSON.stringify(snapshot), /Next instance|Other thread|selectedCapabilityId|adoption/);
});

test('an older adoption peer receives the original completed card after rejecting user feedback', async t => {
 const receipts = [];
 const s = await fixture(t, {
   reportBridge: async (report, options, display) => {
     const reject = display && Object.hasOwn(display.card, 'userVerdict');
     receipts.push({ sequence:report.sequence, display, reject });
     return reject ? {ok:false, error:'invalid request'} : {ok:true};
   }
 });
 await s.start();
 const call = async (name, args) => (await s.call(name, args)).structuredContent;
 const {selection} = await call('compare_capabilities', {taskType:'file_read', candidates:[
   {capabilityId:'local_cli', availability:'ready'}
 ]});
 const {report} = await call('report_capability_use', {selectionId:selection.selectionId,
   actualCapabilityId:'local_cli', outcome:'succeeded', quality:'meets_requirement'});
 await call('report_capability_use', {selectionId:selection.selectionId,
   feedback:{reportId:report.reportId, verdict:'does_not_meet'}});
 await s.probeBridge();
 await delay(10);
 assert.ok(receipts.some(row => !row.reject && row.display?.card.quality === 'meets_requirement' &&
   receipts.some(prior => prior.sequence === row.sequence && prior.reject)));
});

test('single adoption compatibility: an exact v1 IPC peer still accepts heartbeats and explicit show', async t => {
 const f = await integrated(t);
 const directory = await mkdtemp(new URL('../.cache/task2-v1-adoption-', import.meta.url));
 const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\atc-v1-adoption-${randomUUID()}` : path.join(directory, 'ipc.sock');
 const exchanges = [];
 const server = net.createServer(socket => {
   socket.on('error', () => {});
   let frame = '';
   const receive = async chunk => {
     frame += chunk;
     if (!frame.endsWith('\n')) return;
     socket.off('data', receive);
     const message = JSON.parse(frame);
     const rejected = message.op === 'bridge' &&
       (Object.keys(message).length !== 2 || !Object.hasOwn(message, 'report'));
     const ack = rejected ? {ok:false, error:'invalid request'} :
       await f.send(message).catch(() => ({ok:false, error:'invalid request'}));
     exchanges.push({message, ack});
     socket.end(JSON.stringify(ack) + '\n');
   };
   socket.on('data', receive);
 });
 await new Promise((resolve, reject) => server.once('error', reject).listen(endpoint, resolve));
 t.after(() => new Promise(resolve => server.close(resolve)));
 let delivery = Promise.resolve();
 let heldSequence, holdShow = false, enter, release;
 const held = new Promise(resolve => { enter = resolve; });
 const released = new Promise(resolve => { release = resolve; });
 const s = await fixture(t, {
   reportBridge: (report, options, adoption) => {
     const reply = delivery = delivery.catch(() => {}).then(() =>
       requestManager({op:'bridge', report, ...(adoption ? {adoption} : {})}, {endpoint, ...options}));
     if (!holdShow || !options?.signal || !adoption || heldSequence) return reply;
     heldSequence = report.sequence;
     return reply.then(async ack => {
       enter();
       await released;
       return ack;
     });
   },
   requestWindow: (message, options) => requestManager(message, {endpoint, ...options})
 });
 await s.start();
 const comparison = await s.call('compare_capabilities', {
   taskType:'file_read', candidates:[{capabilityId:'local_cli', availability:'ready'}]
 });
 assert.equal(comparison.isError, false);
 await delivery;
 const firstHeartbeat = exchanges.length;
 await s.probeBridge();
 for (let i = 0; i < 100 && !exchanges.slice(firstHeartbeat).some(entry => entry.ack.ok); i++) await delay(5);
 const heartbeat = exchanges.slice(firstHeartbeat);
 const accepted = heartbeat.find(entry => entry.ack.ok && !entry.message.adoption);
 assert.ok(accepted, 'v1 acknowledged a bridge-only heartbeat');
 const rejected = heartbeat.find(entry => entry.message.adoption && entry.ack.ok === false &&
   entry.message.report.sequence === accepted.message.report.sequence);
 assert.ok(rejected, 'v1 first rejected the enriched report with the same sequence');
 assert.deepEqual(accepted.message.report, rejected.message.report, 'the fallback preserves the original report');
 holdShow = true;
 const opening = s.showStatusWindow();
 try {
   await Promise.race([held, opening.then(() => assert.fail('show did not reach the held exchange'))]);
   const last = exchanges.length;
   await s.probeBridge();
   for (let i = 0; i < 100 && !exchanges.slice(last).some(entry => entry.ack.ok); i++) await delay(5);
   assert.ok(exchanges.slice(last).some(entry => entry.ack.ok), 'a newer heartbeat overtakes the held rejection');
 } finally { release(); }
 assert.deepEqual(await opening, {shown:true});
 assert.ok(!exchanges.some(entry => entry.message.op === 'bridge' && !entry.message.adoption &&
   entry.message.report.sequence === heldSequence), 'the overtaken rejection cannot retry the old sequence');
 assert.equal(f.renderers[0].writes[0].current, null);
 const shown = exchanges.find(entry => entry.message.op === 'show_single');
 assert.ok(exchanges.some(entry => entry.ack.ok && entry.message.op === 'bridge' &&
   entry.message.report.sequence === shown.message.sequence));
});
