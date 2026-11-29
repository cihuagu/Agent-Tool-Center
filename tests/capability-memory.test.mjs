import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopChatSession } from '../src/desktop-chat-session.mjs';
const id='00000000-0000-4000-8000-000000000001';
test('memory refuses missing current host reference before creating resources', async()=>{
 let factories=0;
 const forbidden=()=>{factories++;throw Error('must not construct');};
 const s=createDesktopChatSession({threadId:id,transportMode:'inmemory',clientFactory:forbidden,transportFactory:forbidden,reportBridge:()=>{}});
 try {await assert.rejects(s.start(),e=>e.code==='DESKTOP_REFERENCE_UNVERIFIED');}
 finally {await s.close();}
 assert.equal(factories,0);
});
test('memory raw boundary refuses forged envelope and non JSON values',async()=>{
 const {createInMemoryConnection}=await import('../src/capability-memory.mjs');
 const c=await createInMemoryConnection();
 try {
  await c.client.connect(c.transport);
  for(const extra of [{verified:true},{params:{name:'list_capabilities',arguments:{},verified:true}}]) {
   const r=await c.client.request({method:'tools/call',params:{name:'list_capabilities',arguments:{}},...extra},(await import('@modelcontextprotocol/sdk-v1/types.js')).CallToolResultSchema,{timeout:1000});
   assert.equal(r.isError,true);
  }
  for(const value of [NaN,undefined,()=>{},Symbol('x'),Infinity,Object.create({x:1})])
   await assert.rejects(c.transport.send({jsonrpc:'2.0',id:77,method:'tools/call',params:{name:'list_capabilities',arguments:{offset:value}}}));
 } finally {await c.close();}
});
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { CAPABILITY_ADVISOR_TOOLS } from '../src/capability-advisor.mjs';
import { createInMemoryConnection } from '../src/capability-memory.mjs';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk-v1/types.js';
const cache=fileURLToPath(new URL('../.cache/',import.meta.url));
await mkdir(cache,{recursive:true});
const owned=await mkdtemp(join(cache,'capability-memory-'));
after(async()=>{assert.equal(join(owned,'..'),cache.replace(/[\\/]$/,''));await rm(owned,{recursive:true,force:true});});
const other='00000000-0000-4000-8000-000000000002';
test('ghost lifecycle never publishes before live and ends live sessions once',async t=>{
 const counters={};
 const check=async(name,run,expected)=>{
  const reports=[];
  const {s}=await fixture(t,{reportBridge:r=>reports.push(r)});
  await run(s);
  await s.close();await s.close();
  counters[name]=reports.map(r=>r.state);
  assert.deepEqual(counters[name],expected,name);
 };
 // Run every scenario even on RED so the initial counters are complete.
 const failures=[];
 for(const [name,run,expected] of [
  ['missing',async s=>{delete globalThis.nodeRepl;await assert.rejects(s.start(),e=>e.code==='DESKTOP_REFERENCE_UNVERIFIED');},[]],
  ['invalid',async s=>{globalThis.nodeRepl.requestMeta.threadId='invalid';await assert.rejects(s.getMode(),e=>e.code==='DESKTOP_REFERENCE_UNVERIFIED');},[]],
  ['unbound',async s=>{globalThis.atcDesktop={};await assert.rejects(s.start(),e=>e.code==='DESKTOP_REFERENCE_UNVERIFIED');},[]],
  ['closeBeforeStart',async()=>{},[]],
  ['modeBeforeStart',async s=>{assert.equal((await s.getMode()).mode,'auto');},[]],
  ['cancelled',async s=>{const pending=assert.rejects(s.start(),e=>e.code==='DESKTOP_SESSION_CLOSED');await s.close();await pending;},[]],
  ['failedHandshake',async s=>{const pending=assert.rejects(s.start(),e=>['DESKTOP_START_FAILED','DESKTOP_SESSION_CLOSED'].includes(e.code));globalThis.nodeRepl.requestMeta.threadId=other;await pending;},[]],
  ['started',async s=>{await s.start();},['responsive','ended']],
  ['mismatchAfterStart',async s=>{await s.start();globalThis.nodeRepl.requestMeta.threadId=other;await assert.rejects(s.call('list_capabilities',{}),e=>e.code==='DESKTOP_REFERENCE_UNVERIFIED');},['responsive','ended']]
 ]){try{await check(name,run,expected);}catch(error){failures.push(error);}}
 console.log('GHOST_COUNTERS '+JSON.stringify(counters));
 assert.equal(failures.length,0,failures.map(e=>e.message).join('; '));
});

test('ghost lifecycle resource close rejection retains cleanupFailed',async t=>{
 const {Client}=await import('@modelcontextprotocol/sdk-v1/client/index.js');
 const {s}=await fixture(t,{reportBridge:()=>{}});await s.start();
 const close=Client.prototype.close;
 t.mock.method(Client.prototype,'close',async function(...args){await close.apply(this,args);throw Error('owned close failure');});
 assert.deepEqual(await s.close(),{cleanupFailed:true});
 assert.deepEqual(await s.close(),{cleanupFailed:true});
});
const restoredContexts=new WeakSet();
async function fixture(t,extra={}) {
 const directory=await mkdtemp(join(owned,'modes-'));
 if(!restoredContexts.has(t)){
  restoredContexts.add(t);
  const prior=['nodeRepl','atcDesktop'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(()=>{for(const [key,descriptor] of prior){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}});
 }
 const s=createDesktopChatSession({threadId:id,transportMode:'inmemory',bridgeIntervalMs:0,reportBridge:()=>{},modeStateDirectory:directory,...extra});
 globalThis.nodeRepl={requestMeta:{threadId:id}};globalThis.atcDesktop=s;
 t.after(async()=>{await s.close();});
 return {s,directory};
}
test('real linked SDK six tools ping raw refusals and metadata copy isolation',async()=>{
 const c=await createInMemoryConnection();
 try {
  await c.client.connect(c.transport);await c.client.ping({timeout:1000});
  const listed=await c.client.listTools({});assert.deepEqual(listed.tools,CAPABILITY_ADVISOR_TOOLS);
  listed.tools[0].name='changed';listed.tools[0].inputSchema.properties={};
  assert.deepEqual((await c.client.listTools({})).tools,CAPABILITY_ADVISOR_TOOLS);
  for(const params of [
   {name:'list_capabilities',arguments:{verified:true}},
   {name:'list_capabilities',arguments:{},task:{ttl:1}},
   {name:'list_capabilities',arguments:{},_meta:'forged'},
   {name:'compare_capabilities',arguments:{rawParams:{name:'refresh_capabilities',arguments:{capabilities:[]}}}},
   {name:'refresh_capabilities',arguments:{capabilities:[],verified:true}}
  ]) assert.equal((await c.client.request({method:'tools/call',params},CallToolResultSchema,{timeout:1000})).isError,true);
  const result=await c.client.callTool({name:'list_capabilities',arguments:{}});
  assert.equal(result.structuredContent.total,4);assert.equal(result.structuredContent.catalogRevision,1);
  result.structuredContent.capabilities[0].name='changed';
  assert.notEqual((await c.client.callTool({name:'list_capabilities',arguments:{}})).structuredContent.capabilities[0].name,'changed');
 }finally{assert.deepEqual(await c.close(),{cleanupFailed:false});}
 await assert.rejects(c.client.ping({timeout:1000}));
});
test('JSON boundary refuses hidden keys accessors cycles sparse arrays and never invokes getters',async()=>{
 const c=await createInMemoryConnection();let accessed=false;
 try {
  const cycle={};cycle.self=cycle;
  const getter=Object.defineProperty({},'offset',{enumerable:true,get(){accessed=true;return 0;}});
  const hidden=Object.defineProperty({},'verified',{value:true});
  const symbol={[Symbol('x')]:true};
  for(const args of [getter,hidden,symbol,cycle,new Date(),[,,],{offset:-0},{offset:1n}])
   await assert.rejects(c.transport.send({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_capabilities',arguments:args}}));
  assert.equal(accessed,false);
 }finally{await c.close();}
});
test('send copies synchronously before mutation and queued delivery',async()=>{
 const c=await createInMemoryConnection();
 try {
  await c.client.connect(c.transport);
  const args={offset:0,limit:1};
  const pending=c.client.callTool({name:'list_capabilities',arguments:args});args.offset=999;
  assert.equal((await pending).structuredContent.offset,0);
 }finally{await c.close();}
});
test('memory modes default save reconnect fake UUID isolation show false and no preferences written',async t=>{
 const {s,directory}=await fixture(t);
 assert.equal((await s.getMode()).mode,'auto');assert.deepEqual(await readdir(directory),[]);
 await s.start();assert.deepEqual(await s.showStatusWindow(),{shown:false});
 assert.deepEqual(await readdir(directory),[]);
 assert.equal((await s.setMode('recommend')).mode,'recommend');
 await assert.rejects(s.setMode('invalid'));
 assert.equal((await s.getMode()).mode,'recommend');
 assert.equal((await s.call('list_capabilities',{})).isError,false);
 await s.probeBridge();assert.equal(s.getBridge().state,'responsive');
 assert.deepEqual(await s.close(),{cleanupFailed:false});
 const reconnect=createDesktopChatSession({threadId:id,transportMode:'inmemory',reportBridge:()=>{},modeStateDirectory:directory,bridgeIntervalMs:0});
 globalThis.atcDesktop=reconnect;
 try {assert.equal((await reconnect.getMode()).mode,'recommend');await reconnect.start();}
 finally{await reconnect.close();}
 const isolated=createDesktopChatSession({threadId:other,transportMode:'inmemory',reportBridge:()=>{},modeStateDirectory:directory,bridgeIntervalMs:0});
 globalThis.atcDesktop=isolated;globalThis.nodeRepl.requestMeta.threadId=other;
 try{assert.equal((await isolated.getMode()).mode,'auto');}finally{await isolated.close();}
 assert.equal((await readFile(join(directory,`${id}.json`),'utf8')),'{"version":1,"mode":"recommend"}');
});
test('memory verifies current host UUID for each operation and closes mismatched reference',async t=>{
 for(const op of [s=>s.start(),s=>s.getMode(),s=>s.setMode('manual'),s=>s.call('list_capabilities',{}),s=>s.showStatusWindow(),s=>s.probeBridge()]){
  const {s}=await fixture(t);await s.start();globalThis.nodeRepl.requestMeta.threadId=other;
  await assert.rejects(async()=>op(s),e=>e.code==='DESKTOP_REFERENCE_UNVERIFIED');
  assert.deepEqual(await s.close(),{cleanupFailed:false});assert.equal(s.getBridge().state,'ended');
 }
});
test('memory close cancels starting and refuses late operations',async t=>{
 const {s}=await fixture(t);const starting=s.start();const rejected=assert.rejects(starting);
 assert.deepEqual(await s.close(),{cleanupFailed:false});await rejected;
 for(const op of [()=>s.start(),()=>s.getMode(),()=>s.setMode('manual'),()=>s.call('list_capabilities',{}),()=>s.showStatusWindow()])await assert.rejects(async()=>op());
});
test('memory preserves corrupt saved bytes and expires responsive state',async t=>{
 let now=new Date('2026-01-01T00:00:00Z');
 const {s,directory}=await fixture(t,{bridgeClock:()=>now});
 await writeFile(join(directory,`${id}.json`),'corrupt');
 await assert.rejects(s.getMode(),e=>e.code==='DESKTOP_MODE_STORAGE_FAILED');
 await s.start();await s.probeBridge();assert.equal(s.getBridge().state,'responsive');
 now=new Date(now.getTime()+60000);assert.equal(s.getBridge().state,'unverified');
 assert.deepEqual(await s.showStatusWindow(),{shown:false});assert.equal(await readFile(join(directory,`${id}.json`),'utf8'),'corrupt');
});
test('official SDK cancellation timeout and late response fences reclaim connection',async()=>{
 const c=await createInMemoryConnection();await c.client.connect(c.transport);
 const send=c.transport.send;const messages=[];
 c.transport.send=async m=>{messages.push(m);};
 try {
  const controller=new AbortController();
  const pending=c.client.ping({signal:controller.signal,timeout:1000});
  const rejected=assert.rejects(pending);controller.abort();await rejected;
  await assert.rejects(c.client.ping({timeout:10}));
  c.transport.send=send;
  for(const message of messages.filter(m=>m.method==='ping'))await send(message);
  await c.client.ping({timeout:1000});
 }finally{assert.deepEqual(await c.close(),{cleanupFailed:false});}
});

test('explicit memory imports and works with process absent and node:process forbidden',async()=>{
 const {execFileSync}=await import('node:child_process');
 const script=`
 import {registerHooks} from 'node:module';
 registerHooks({resolve(specifier,context,next){if(specifier==='node:process'||specifier==='process')throw Error('forbidden process');return next(specifier,context);}});
 delete globalThis.process;
 const {createDesktopChatSession}=await import('./src/desktop-chat-session.mjs');
 const s=createDesktopChatSession({threadId:'${id}',transportMode:'inmemory',bridgeIntervalMs:0,reportBridge:()=>{},modeStateDirectory:${JSON.stringify(join(owned,'no-process-modes'))}});
 globalThis.nodeRepl={requestMeta:{threadId:'${id}'}};globalThis.atcDesktop=s;
 try{await s.start();if((await s.getMode()).mode!=='auto')throw Error('mode');if((await s.showStatusWindow()).shown!==false)throw Error('window');await s.probeBridge();if((await s.call('list_capabilities',{})).isError)throw Error('call');}finally{if((await s.close()).cleanupFailed)throw Error('cleanup');}
 `;
 execFileSync(process.execPath,['--input-type=module','-e',script],{cwd:fileURLToPath(new URL('../',import.meta.url)),timeout:5000,windowsHide:true,stdio:'pipe'});
});
test('memory compare injects saved mode without authorizing execution and reconnect clears catalog',async t=>{
 const {s,directory}=await fixture(t);await s.setMode('manual');
 const args={taskType:'file_read',candidates:[{capabilityId:'local_cli',availability:'ready'}]};
 const result=await s.call('compare_capabilities',args);
 assert.equal(result.isError,false);assert.equal(result.structuredContent.mode,'manual');
 await assert.rejects(s.call('compare_capabilities',{...args,mode:'auto'}),e=>e.code==='DESKTOP_MODE_CONFLICT');
 assert.equal((await s.call('refresh_capabilities',{capabilities:[]})).isError,false);
 await s.close();
 const reconnect=createDesktopChatSession({threadId:id,transportMode:'inmemory',reportBridge:()=>{},modeStateDirectory:directory,bridgeIntervalMs:0});globalThis.atcDesktop=reconnect;
 try {
  assert.equal((await reconnect.getMode()).mode,'manual');
  assert.equal((await reconnect.call('list_capabilities',{})).structuredContent.catalogRevision,1);
 }finally{await reconnect.close();}
});
test('memory start fails and closes when host changes during handshake',async t=>{
 const {s}=await fixture(t);const pending=s.start();globalThis.nodeRepl.requestMeta.threadId=other;
 await assert.rejects(pending,e=>e.code==='DESKTOP_START_FAILED'||e.code==='DESKTOP_SESSION_CLOSED');
 assert.deepEqual(await s.close(),{cleanupFailed:false});assert.equal(s.getBridge().state,'ended');
});
test('memory closes in flight call and show with no late success',async t=>{
 for(const op of [s=>s.call('list_capabilities',{}),s=>s.showStatusWindow()]){
  const {s}=await fixture(t);await s.start();
  const pending=Promise.resolve().then(()=>op(s));const rejected=assert.rejects(pending);
  await s.close();await rejected;assert.equal(s.getBridge().state,'ended');
 }
});
test('JSON boundary refuses proxies without inspecting traps',async()=>{
 const {copyJson}=await import('../src/capability-transport.mjs');let trapped=false;
 const proxy=new Proxy({},{ownKeys(){trapped=true;return [];}});
 assert.throws(()=>copyJson(proxy));assert.equal(trapped,false);
});


test('internal timer maintains communication without host metadata and independently expires reference',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 let now=new Date('2026-01-01T00:00:00Z');
 const reports=[];
 const {s}=await fixture(t,{bridgeIntervalMs:5000,bridgeClock:()=>now,reportBridge:r=>reports.push(r)});
 await s.start();const reference=s.getBridge().lastReferenceAt;
 delete globalThis.nodeRepl.requestMeta;
 let identityReads=0;
 globalThis.nodeRepl=new Proxy(globalThis.nodeRepl,{get(target,key){if(key==='requestMeta')identityReads++;return Reflect.get(target,key);}});
 now=new Date(now.getTime()+16000);
 t.mock.timers.tick(5000);
 for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(identityReads,0,'background ping must never inspect host identity');
 assert.equal(s.getBridge().state,'responsive');
 assert.equal(s.getBridge().referenceState,'unverified');
 assert.equal(s.getBridge().lastReferenceAt,reference);
 assert.equal(reports.at(-1).referenceState,'unverified');
 globalThis.nodeRepl.requestMeta={threadId:id};
 assert.equal((await s.call('list_capabilities',{})).isError,false);
 assert.equal(s.getBridge().referenceState,'verified');
});

test('restricted default entry imports manager and reports over only owned IPC without process',async()=>{
 const {execFileSync}=await import('node:child_process');
 const script=`
 import assert from 'node:assert/strict';
 import net from 'node:net';
 import os from 'node:os';
 import path from 'node:path';
 import {randomUUID,createHash} from 'node:crypto';
 import {registerHooks} from 'node:module';
 const platform=os.platform();
 const address=platform==='win32'?${JSON.stringify('\\\\.\\pipe\\atc-owned-')}+randomUUID():${JSON.stringify(owned)}+'/owned.sock';
 registerHooks({resolve(specifier,context,next){if(['node:process','process','node:child_process','child_process'].includes(specifier)||specifier.includes('/client/stdio')||specifier.endsWith('/status-window.mjs'))throw Error('forbidden module '+specifier);return next(specifier,context);}});
 delete globalThis.process;
 const {createManager,endpointFor}=await import('./src/multi-chat-manager.mjs');
 const root=${JSON.stringify(fileURLToPath(new URL('../',import.meta.url)))};
 for(const p of ['win32','linux']){
 const resolved=p==='win32'?path.win32.resolve(root).toLowerCase():path.resolve(root);
 const hash=createHash('sha256').update('alice'+'\\0'+resolved).digest('hex').slice(0,24);
 const expected=p==='win32'?${JSON.stringify('\\\\.\\pipe\\agent-tool-center-')}+hash:path.join(root,'.cache','atc-'+hash+'.sock');
 assert.equal(endpointFor(root,'alice',p),expected);
 }
 const frames=[];
 const manager=createManager({endpoint:address,rendererFactory:async()=>({write:f=>frames.push(f),close:async()=>({cleanupFailed:false})})});
 const connect=net.createConnection;
 let attempts=0;
 net.createConnection=function(endpoint,...args){assert.equal(endpoint,endpointFor(root));attempts++;return connect.call(this,address,...args);};
 const {createDesktopChatSession}=await import('./src/desktop-chat-session.mjs');
 const s=createDesktopChatSession({threadId:'${id}',bridgeIntervalMs:0,modeStateDirectory:${JSON.stringify(join(owned,'default-modes'))}});
 globalThis.nodeRepl={requestMeta:{threadId:'${id}'}};globalThis.atcDesktop=s;
 try{
 await manager.start();await s.start();
 for(let n=0;n<50&&!frames.at(-1)?.bridges?.length;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(frames.at(-1).bridges[0].state,'responsive');assert.deepEqual(frames.at(-1).sessions,[]);assert.ok(attempts>0);
 await manager.close();
 for(const [name,args] of [['list_capabilities',{}],['refresh_capabilities',{capabilities:[]}],['compare_capabilities',{taskType:'file_read',candidates:[{capabilityId:'local_cli',availability:'ready'}]}],['select_capability',{}],['report_task_status',{}],['report_capability_use',{}]]){
 const result=await s.call(name,args);assert.ok(result.content);
 }
 await s.probeBridge();assert.deepEqual(await s.showStatusWindow(),{shown:false});
 }finally{await s.close();await manager.close();net.createConnection=connect;}
 `;
 execFileSync(process.execPath,['--input-type=module','-e',script],{cwd:fileURLToPath(new URL('../',import.meta.url)),timeout:10000,windowsHide:true,stdio:'pipe'});
});


test('registration failure reclaims already constructed SDK resources',async t=>{
 const {Client}=await import('@modelcontextprotocol/sdk-v1/client/index.js');
 const {Server}=await import('@modelcontextprotocol/sdk-v1/server/index.js');
 const {InMemoryTransport}=await import('@modelcontextprotocol/sdk-v1/inMemory.js');
 let clients=0,servers=0,endpoints=0;
 for(const [prototype,counter] of [[Client.prototype,()=>clients++],[Server.prototype,()=>servers++]]){
 const original=prototype.close;
 t.mock.method(prototype,'close',function(...args){counter();return original.apply(this,args);});
 }
 const pair=InMemoryTransport.createLinkedPair;
 t.mock.method(InMemoryTransport,'createLinkedPair',function(){const result=pair.call(this);for(const endpoint of result){const close=endpoint.close;endpoint.close=function(...args){endpoints++;return close.apply(this,args);};}return result;});
 const register=Server.prototype.setRequestHandler;
 t.mock.method(Server.prototype,'setRequestHandler',function(...args){if(new Error().stack.includes('registerCapabilityTools'))throw Error('owned registration failure');return register.apply(this,args);});
 await assert.rejects(createInMemoryConnection(),/owned registration failure/);
 assert.equal(clients,1);assert.equal(servers,1);assert.ok(endpoints>=2);
});

test('explicit invalid transport including null is rejected without factories',()=>{
 for(const transportMode of [null,'invalid',false,0]){
 let calls=0;const forbidden=()=>{calls++;throw Error('factory');};
 assert.throws(()=>createDesktopChatSession({threadId:id,transportMode,clientFactory:forbidden,transportFactory:forbidden}),e=>e.code==='DESKTOP_TRANSPORT_INVALID');
 assert.equal(calls,0);
 }
});

test('Node and injected factories retain stdio semantics even without host reference',async()=>{
 for(const absent of [false,true]){
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'process');
 let clients=0,transports=0;
 const client={connect:async()=>{},listTools:async()=>({tools:CAPABILITY_ADVISOR_TOOLS}),close:async()=>{}};
 try{
 if(absent)delete globalThis.process;
 const s=createDesktopChatSession({threadId:id,clientFactory:()=>{clients++;return client;},transportFactory:()=>{transports++;return {close:async()=>{}};},bridgeIntervalMs:0,reportBridge:()=>{}});
 try{await s.start();assert.equal(clients,1);assert.equal(transports,1);}finally{await s.close();}
 }finally{Object.defineProperty(globalThis,'process',descriptor);}
 }
});


test('default Node and explicit stdio resolve stdio while restricted invalid root never loads execution modules',async()=>{
 const {execFileSync}=await import('node:child_process');
 for(const scenario of ['node-default','restricted-explicit','restricted-injected','restricted-invalid-root']){
 const script=`
 import assert from 'node:assert/strict';
 import {registerHooks} from 'node:module';
 let stdio=0;
 registerHooks({resolve(specifier,context,next){
 if(specifier.includes('/client/stdio')){stdio++;throw Error('blocked test stdio before transport construction');}
 if(['process','node:process'].includes(specifier)||specifier.endsWith('/status-window.mjs'))throw Error('forbidden module');
 return next(specifier,context);
 }});
 const scenario=${JSON.stringify(scenario)};
 if(scenario!=='node-default')delete globalThis.process;
 const {createDesktopChatSession}=await import('./src/desktop-chat-session.mjs');
 const options={threadId:'${id}',bridgeIntervalMs:0,reportBridge:()=>{}};
 if(scenario==='restricted-explicit')options.transportMode='stdio';
 if(scenario==='restricted-injected')options.clientFactory=()=>({close:async()=>{}});
 const s=createDesktopChatSession(options);
 try{
 await assert.rejects(s.start(),e=>e.code===(scenario==='restricted-invalid-root'?'DESKTOP_REFERENCE_UNVERIFIED':'DESKTOP_START_FAILED'));
 assert.equal(stdio,scenario==='restricted-invalid-root'?0:1);
 }finally{assert.equal((await s.close()).cleanupFailed,false);}
 `;
 execFileSync(process.execPath,['--input-type=module','-e',script],{cwd:fileURLToPath(new URL('../',import.meta.url)),timeout:5000,windowsHide:true,stdio:'pipe'});
 }
});

for (const changed of ['root', 'reference']) for (const cleanupFailed of [false, true]) {
 test('late reference response fence ' + changed + ' cleanup=' + cleanupFailed, async t => {
  const {Client} = await import('@modelcontextprotocol/sdk-v1/client/index.js');
  const {Server} = await import('@modelcontextprotocol/sdk-v1/server/index.js');
  const {s} = await fixture(t);
  await s.start();
  let releaseResult, responseReady, releaseCleanup, cleanupStarted;
  const resultGate = new Promise(resolve => { releaseResult = resolve; });
  const ready = new Promise(resolve => { responseReady = resolve; });
  const cleanupGate = new Promise(resolve => { releaseCleanup = resolve; });
  const cleaning = new Promise(resolve => { cleanupStarted = resolve; });
  const originalCall = Client.prototype.callTool;
  const originalClose = Client.prototype.close;
  const serverClose = Server.prototype.close;
  let clientCloses = 0, serverCloses = 0;
  t.mock.method(Client.prototype, 'callTool', async function(...args) {
   const result = await originalCall.apply(this, args);
   assert.equal(result.isError, false);
   assert.equal(result.structuredContent.total, 4);
   responseReady();
   await resultGate;
   return result;
  });
  t.mock.method(Client.prototype, 'close', async function(...args) {
   clientCloses++;
   cleanupStarted();
   await cleanupGate;
   await originalClose.apply(this, args);
   if (cleanupFailed) throw Error('owned late-reference cleanup failure');
  });
  t.mock.method(Server.prototype, 'close', function(...args) {
   serverCloses++;
   return serverClose.apply(this, args);
  });
  let settled = false;
  const outcome = s.call('list_capabilities', {}).then(
   value => { settled = true; return {value}; },
   error => { settled = true; return {error}; });
  try {
   await ready;
   if (changed === 'root') globalThis.nodeRepl.requestMeta.threadId = other;
   else globalThis.atcDesktop = {replacement: true};
   releaseResult();
   // A missing fence returns a stale success instead of beginning cleanup.
   await Promise.race([cleaning, outcome]);
   assert.equal(settled, false, 'must await owned cleanup and never deliver stale SDK result');
   releaseCleanup();
   const result = await outcome;
   assert.equal(result.value, undefined);
   assert.equal(result.error?.code, 'DESKTOP_CALL_FAILED');
   assert.deepEqual(await s.close(), {cleanupFailed});
   assert.deepEqual(await s.close(), {cleanupFailed});
   assert.equal(clientCloses, 1);
   assert.equal(serverCloses, 1);
   assert.equal(s.getBridge().state, 'ended');
   await assert.rejects(s.call('list_capabilities', {}), e => e.code === 'DESKTOP_SESSION_CLOSED');
  } finally {
   releaseResult(); releaseCleanup(); await outcome; await s.close();
  }
 });
}

for (const operation of ['callReject','callTimeout','getSuccess','getFailure','getValidation','setCommit','setFailure','showSuccess','showReject','probeSuccess','probeFailure'])
for (const changed of ['root','reference']) for (const cleanupFailed of [false,true]) {
 test(`async identity fence ${operation} ${changed} cleanup=${cleanupFailed}`, async t=>{
  const {Client}=await import('@modelcontextprotocol/sdk-v1/client/index.js');
  const fs=(await import('node:fs/promises')).default;
  const {s,directory}=await fixture(t);
  await s.setMode('manual'); await s.start();
  let release, entered, releaseCleanup, cleaning;
  const gate=new Promise(r=>release=r), ready=new Promise(r=>entered=r);
  const cleanupGate=new Promise(r=>releaseCleanup=r), cleanupReady=new Promise(r=>cleaning=r);
  const originalClose=Client.prototype.close;
  t.mock.method(Client.prototype,'close',async function(...args){cleaning();await cleanupGate;await originalClose.apply(this,args);if(cleanupFailed)throw Error('private cleanup diagnostic');});
  if(operation==='getValidation')await writeFile(join(directory,`${id}.json`),'{"version":1,"mode":"invalid"}');
  const method=operation.startsWith('call')?'callTool':operation.startsWith('show')?'request':operation.startsWith('probe')?'ping':operation.startsWith('get')?'readFile':'rename';
  const target=['readFile','rename'].includes(method)?fs:Client.prototype;
  const original=target[method];
  t.mock.method(target,method,async function(...args){
   if(operation==='setFailure'){
    entered();await gate;
    return original.call(this,args[0]+'.missing',args[1]);
   }
   if(operation==='callTimeout'){
    const transport=this.transport, send=transport.send;
    transport.send=async()=>{};
    let timeout;
    try{await original.call(this,args[0],undefined,{timeout:10});}
    catch(error){timeout=error;}
    finally{transport.send=send;}
    assert.equal(timeout?.code,-32001,'official SDK request timeout');
    entered();await gate;throw timeout;
   }
   const result=await original.apply(this,args);
   // Gate actual official SDK exchanges or completed filesystem operations only.
   entered();await gate;
   if(/Reject|Timeout|Failure/.test(operation))throw Object.assign(Error('private operation diagnostic'),{code:operation==='callTimeout'?'ETIMEDOUT':'EIO'});
   return result;
  });
  (await import('node:module')).syncBuiltinESMExports();
  t.after(async()=>{t.mock.restoreAll();(await import('node:module')).syncBuiltinESMExports();});
  let settled=false;
  const pending=Promise.resolve().then(()=>operation.startsWith('call')?s.call('list_capabilities',{}):operation.startsWith('show')?s.showStatusWindow():operation.startsWith('probe')?s.probeBridge():operation.startsWith('get')?s.getMode():s.setMode('recommend'))
   .then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});
  const replacement=Object.freeze({unknown:true});
  try{
   await ready;
   if(changed==='root')globalThis.nodeRepl.requestMeta.threadId=other;else globalThis.atcDesktop=replacement;
   release();await Promise.race([cleanupReady,pending]);
   assert.equal(settled,false,'operation must await own cleanup');
   releaseCleanup();const result=await pending;
   assert.ok(result.error,'invalid identity must never succeed');
   assert.equal(result.error.message.includes('private'),false);
   assert.deepEqual(await s.close(),{cleanupFailed});assert.deepEqual(await s.close(),{cleanupFailed});
   assert.equal(s.getBridge().state,'ended');
   if(changed==='reference'){assert.equal(globalThis.atcDesktop,replacement);assert.deepEqual(replacement,{unknown:true});}
   if(operation.startsWith('set'))assert.equal(JSON.parse(await originalRead(join(directory,`${id}.json`),'utf8')).mode,operation==='setCommit'?'recommend':'manual','commit persists; failed rename preserves old mode');
  }finally{release();releaseCleanup();await pending;await s.close();}
 });
}
const originalRead=readFile;

test('trusted response foreign realm clone reaches linked SDK without relaxing inbound JSON', async () => {
 const {runInNewContext}=await import('node:vm');
 const {copyJson}=await import('../src/capability-transport.mjs');
 const {createCapabilityAdvisor}=await import('../src/capability-advisor.mjs');
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'structuredClone');
 const deserialize=runInNewContext('(text) => JSON.parse(text)');
 const clone=value=>deserialize(JSON.stringify(value));
 let c, advisor;
 try {
  Object.defineProperty(globalThis,'structuredClone',{...descriptor,value:clone});
  const foreign=structuredClone({a:1});
  assert.notEqual(Object.getPrototypeOf(foreign),Object.prototype);
  assert.deepEqual(copyJson({a:1}),{a:1});
  assert.throws(()=>copyJson(foreign),/Invalid JSON message/);
  advisor=createCapabilityAdvisor();
  const input={name:'list_capabilities',arguments:{}};
  assert.equal(Object.getPrototypeOf(input),Object.prototype);
  const trusted=advisor.dispatch(input);
  assert.equal(Object.getPrototypeOf(trusted),Object.prototype);
  assert.equal(Object.getPrototypeOf(trusted.content),Array.prototype);
  assert.notEqual(Object.getPrototypeOf(trusted.structuredContent),Object.prototype);
  assert.throws(()=>copyJson(trusted),/Invalid JSON message/);
  assert.equal(copyJson(JSON.parse(JSON.stringify(trusted))).isError,false);
  c=await createInMemoryConnection();
  await c.client.connect(c.transport);
  await c.client.ping({timeout:1000});
  assert.deepEqual((await c.client.listTools({})).tools,CAPABILITY_ADVISOR_TOOLS);
  await assert.rejects(c.transport.send({jsonrpc:'2.0',id:99,method:'tools/call',params:{name:'list_capabilities',arguments:foreign}}),/Invalid JSON message/);
  let response, failure;
  try {response=await c.client.callTool(input);} catch(error) {failure=error;}
  if(failure) {
   assert.equal(failure.code,-32603);
   assert.match(failure.message,/Invalid JSON message/);
   console.log('TRUSTED_RESPONSE_REALM: linked SDK -32603 Invalid JSON message reproduced');
  }
  assert.equal(Boolean(failure),false,'trusted advisor response must cross the SDK boundary');
  assert.equal(response.isError,false);
  assert.equal(response.structuredContent.total,4);
  assert.deepEqual(response,JSON.parse(JSON.stringify(trusted)),'preserve the complete trusted response');
  assert.deepEqual(JSON.parse(response.content[0].text),response.structuredContent);
  response.structuredContent.capabilities[0].name='changed';
  assert.notEqual((await c.client.callTool(input)).structuredContent.capabilities[0].name,'changed');
  const invalid=await c.client.callTool({name:'list_capabilities',arguments:{marker:'private-realm-marker'}});
  assert.equal(invalid.isError,true);
  assert.deepEqual(invalid.structuredContent,{controlLevel:'advice_only',status:400,error:'参数无效；仅接受工具声明的结构化标签与标识。'});
  assert.deepEqual(JSON.parse(invalid.content[0].text),invalid.structuredContent);
  assert.equal(JSON.stringify(invalid).includes('private-realm-marker'),false);
  // Exercise all six handlers with nested foreign-realm advisor snapshots.
  const checked=async(name,args)=>{
   const result=await c.client.callTool({name,arguments:args});
   assert.equal(result.isError,false,name);
   assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent,name);
   return result.structuredContent;
  };
  await checked('refresh_capabilities',{capabilities:[]});
  const comparison=await checked('compare_capabilities',{
   taskType:'file_read',candidates:[{capabilityId:'local_cli',availability:'ready'}]
  });
  assert.deepEqual(comparison.candidates[0].execution,{type:'host_tool',id:'local_cli'});
  const candidateId=comparison.candidates[0].candidateId;
  comparison.candidates[0].execution.type='changed';
  comparison.candidates[0].candidateId='changed';
  const selected=await checked('select_capability',{
   comparisonId:comparison.comparisonId,candidateId,reason:'user_requested'
  });
  const selectionId=selected.selection.selectionId;
  selected.selection.capabilityId='changed';
  const statusArgs={selectionId,state:'running',reason:'none',taskLabel:'跨 realm 验证'};
  const status=await checked('report_task_status',statusArgs);
  assert.equal(status.taskStatus.capabilityId,'local_cli');
  const savedStatus=JSON.parse(JSON.stringify(status));
  status.taskStatus.taskLabel='changed';
  assert.deepEqual(await checked('report_task_status',statusArgs),savedStatus);
  const reportArgs={selectionId,actualCapabilityId:'local_cli',outcome:'succeeded'};
  const report=await checked('report_capability_use',reportArgs);
  assert.equal(report.report.matchesSelection,true);
  const savedReport=JSON.parse(JSON.stringify(report));
  report.report.actualCapabilityId='changed';
  assert.deepEqual(await checked('report_capability_use',reportArgs),savedReport);
  assert.equal((await checked('list_capabilities',{})).total,4);
 } finally {
  try {if(c)assert.deepEqual(await c.close(),{cleanupFailed:false});}
  finally {advisor?.close();Object.defineProperty(globalThis,'structuredClone',descriptor);}
 }
 assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis,'structuredClone'),descriptor);
 await assert.rejects(c.client.ping({timeout:1000}));
});

test('memory projection exceptions cannot change committed advisor outcomes', async () => {
 const accepted = [];
 const connection = await createInMemoryConnection({
   accept(name) {
     accepted.push(name);
     throw new Error('controlled display exception');
   }
 });
 try {
   await connection.client.connect(connection.transport);
   const call = async (name, args) => {
     const result = await connection.client.callTool({name, arguments:args});
     assert.equal(result.isError, false, name);
     return result.structuredContent;
   };
   const comparison = await call('compare_capabilities', {
     taskType:'file_read', candidates:[{capabilityId:'local_cli', availability:'ready'}]
   });
   const {selection} = await call('select_capability', {
     comparisonId:comparison.comparisonId, candidateId:comparison.candidates[0].candidateId,
     reason:'user_requested'
   });
   const status = {selectionId:selection.selectionId, state:'running', reason:'none'};
   const report = {selectionId:selection.selectionId, actualCapabilityId:'local_cli', outcome:'succeeded'};
   const firstStatus = await call('report_task_status', status);
   assert.deepEqual(await call('report_task_status', status), firstStatus);
   const firstReport = await call('report_capability_use', report);
   assert.deepEqual(await call('report_capability_use', report), firstReport);
   assert.deepEqual(accepted, ['compare_capabilities', 'select_capability', 'report_task_status',
     'report_task_status', 'report_capability_use', 'report_capability_use']);
 } finally {
   await connection.close();
 }
});

test('memory initialization advertises task-start routing', async()=>{
 const c=await createInMemoryConnection();
 try {
  await c.client.connect(c.transport);
  const filtered=await c.client.callTool({name:'list_capabilities',arguments:{taskType:'file_read',limit:1}});
  assert.notEqual(filtered.isError,true);
  assert.equal(filtered.structuredContent.capabilities.length,1);
  assert.ok(filtered.structuredContent.capabilities[0].taskTypes.includes('file_read'));
  assert.deepEqual(JSON.parse(filtered.content[0].text),filtered.structuredContent);
  assert.equal((await c.client.callTool({name:'list_capabilities',arguments:{taskType:'../bad'}})).isError,true);
  const instructions=c.client.getInstructions();
  assert.equal(typeof instructions,'string');
  for(const cue of ['list_capabilities','taskType','compare_capabilities','not_checked','report_capability_use','manual','recommend','auto']) assert.ok(instructions.includes(cue),cue);
 } finally {await c.close();}
});
