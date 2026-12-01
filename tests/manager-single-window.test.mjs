import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { createManager, requestManager } from '../src/multi-chat-manager.mjs';
import { createStatusWindowSession } from '../src/status-window.mjs';
import { createWindowPreference } from '../src/status-window-preference.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const cache = new URL('../.cache/', import.meta.url);
const threadId = randomUUID();
const instanceId = randomUUID();
const other = randomUUID();
const report = (extra = {}) => {
  const at = new Date().toISOString();
  return {threadId, instanceId, sequence: 1, startedAt: at, sentAt: at,
    state: 'unverified', lastConfirmedAt: null, referenceState: 'unverified', lastReferenceAt: null, ...extra};
};
const show = (extra = {}) => ({op:'show_single', threadId, instanceId, sequence:1, deadline:Date.now()+1500, ...extra});
const delay = ms => new Promise(r=>setTimeout(r,ms));

test('capacity reservation keeps short IPC available with sixteen valid shows',async t=>{
  let created=0,release;
  const f=await fixture(t,{singleRendererFactory:async()=>{created++;return {
    shown:new Promise(r=>release=r),write(){},async close(){return {cleanupFailed:false};}};}});
  const controllers=Array.from({length:16},()=>new AbortController());
  const outcomes=[];
  try {
    const initial=report();
    await f.request({op:'bridge',report:initial});
    const pending=[];
    for(const [i,c] of controllers.entries()){
      pending.push(requestManager(show({cleanupReceipt:true,deadline:Date.now()+10000}),
        {endpoint:f.endpoint,timeoutMs:11000,signal:c.signal}).then(v=>(outcomes[i]=v),e=>(outcomes[i]={error:e.message})));
      await delay(10);
    }
    assert.equal(created,1);await delay(30);
    const ping=await f.request({op:'ping'}).catch(e=>({error:e.message}));
    console.log('CAPACITY_PRESSURE '+JSON.stringify({ping,created,outcomes}));
    assert.deepEqual(ping,{ok:true},'valid shows leave capacity for short requests');
    assert.equal(outcomes.filter(v=>v?.shown===false).length,4,'four bounded overflows');
    for(const result of outcomes.filter(Boolean))assert.deepEqual(result,{ok:true,shown:false,cleanup:'no_owned'});
    assert.deepEqual(await f.request({op:'bridge',report:{...initial,sequence:2,sentAt:new Date().toISOString()}}),{ok:true});
    const at=new Date().toISOString();
    assert.deepEqual(await f.request({op:'hook',event:{event:'Stop',sessionId:threadId,project:'owned',turnId:other,at,toolName:null,toolUseId:null,subagent:false}}),{ok:true});
    assert.equal(created,1,'overflow never duplicates or closes shared window');
    release(true);await Promise.all(pending);
    assert.equal(outcomes.filter(v=>v.shown===true).length,12);
    console.log('CAPACITY_RESULTS '+JSON.stringify(outcomes));
  }finally{release?.(true);controllers.forEach(c=>c.abort());await f.manager.close();}
});

for(const mode of ['cancel','timeout','disconnect','malformed'])test('capacity slots recover repeated '+mode,async t=>{
  let created=0,closes=0;
  const f=await fixture(t,{singleRendererFactory:async()=>{created++;return {
    shown:new Promise(()=>{}),write(){},async close(){closes++;return {cleanupFailed:false};}};}});
  const owned=[];
  try {
    for(let cycle=0;cycle<3;cycle++){
      const r=report({threadId:randomUUID(),instanceId:randomUUID()});
      await f.request({op:'bridge',report:r});
      const controls=[],pending=[];
      for(let i=0;i<12;i++){
        const message=show({threadId:r.threadId,instanceId:r.instanceId,cleanupReceipt:true,
          deadline:Date.now()+(mode==='timeout'?500:3000)});
        if(mode==='disconnect'||mode==='malformed'){
          const socket=net.createConnection(f.endpoint);owned.push(socket);controls.push(socket);
          await new Promise((resolve,reject)=>{socket.on('error',reject);socket.once('connect',resolve);});
          socket.write(JSON.stringify(message)+'\n');
        }else{
          const abort=new AbortController();controls.push(abort);
          pending.push(requestManager(message,{endpoint:f.endpoint,timeoutMs:3500,signal:abort.signal}).catch(e=>({error:e.message})));
        }
        await delay(7);
      }
      const overflow=await f.request(show({threadId:r.threadId,instanceId:r.instanceId,cleanupReceipt:true}));
      assert.deepEqual(overflow,{ok:true,shown:false,cleanup:'no_owned'});
      if(mode==='cancel')controls.forEach(c=>c.abort());
      if(mode==='disconnect')controls.forEach(c=>c.destroy());
      if(mode==='malformed')controls.forEach(c=>c.write('{"op":"bad"}\n'));
      await Promise.all(pending);await delay(80);
      assert.deepEqual(await f.request({op:'ping'}),{ok:true});
      assert.equal(created,cycle+1,'all twelve slots were available again');
      assert.equal(closes,cycle+1,'last waiter reaps exactly once');
      console.log('CAPACITY_CYCLE '+JSON.stringify({mode,cycle,created,closes}));
    }
  }finally{owned.forEach(s=>s.destroy());await f.manager.close();}
});

for(const mode of ['failed','unknown','hung','manager-close'])test('capacity cleanup pressure '+mode,async t=>{
  let created=0,release;
  const f=await fixture(t,{singleRendererFactory:async()=>{created++;return {
    shown:new Promise(()=>{}),write(){},close(){
      if(mode==='hung')return new Promise(r=>release=r);
      return Promise.resolve(mode==='unknown'?undefined:{cleanupFailed:mode==='failed'});
    }};}});
  const controllers=[],pending=[];const began=Date.now();
  try {
    const r=report();await f.request({op:'bridge',report:r});
    for(let i=0;i<12;i++){
      const c=new AbortController();controllers.push(c);
      pending.push(requestManager(show({cleanupReceipt:true,deadline:Date.now()+10000}),
        {endpoint:f.endpoint,timeoutMs:11000,signal:c.signal}).catch(e=>({error:e.message})));
      await delay(7);
    }
    if(mode==='manager-close'){
      assert.deepEqual(await f.manager.close(),{cleanupFailed:false});
      await Promise.all(pending);return;
    }
    controllers.forEach(c=>c.abort());
    assert.deepEqual(await f.request({op:'ping'}),{ok:true});
    const receipts=await Promise.all(pending);
    assert.equal(receipts.filter(r=>r.cleanup==='unconfirmed').length,1);
    assert.equal(receipts.filter(r=>r.cleanup==='shared').length,11);
    for(let i=0;i<18;i++){
      const outcome=await f.request(show({cleanupReceipt:true}));
      assert.deepEqual(outcome,{ok:true,shown:false,cleanup:'no_owned'},'completed uncertain cleanup releases IPC counter, retains renderer fence');
    }
    assert.equal(created,1);
    console.log('CAPACITY_UNCERTAIN '+JSON.stringify({mode,created,elapsed:Date.now()-began,receipts}));
  }finally{release?.({cleanupFailed:true});console.log('CAPACITY_FINAL '+mode+' '+JSON.stringify(await f.manager.close()));}
});

test('receipt never acquired on rejected or expired instance',async t=>{
  let now=new Date();const f=await fixture(t,{clock:()=>now});
  assert.deepEqual(await f.request(show({cleanupReceipt:true})),{ok:true,shown:false,cleanup:'no_owned'});
  const r=report({startedAt:now.toISOString(),sentAt:now.toISOString()});
  await f.request({op:'bridge',report:r});
  assert.deepEqual(await f.request(show({instanceId:other,cleanupReceipt:true})),{ok:true,shown:false,cleanup:'no_owned'});
  now=new Date(now.getTime()+15001);
  assert.deepEqual(await f.request(show({cleanupReceipt:true})),{ok:true,shown:false,cleanup:'no_owned'});
  assert.equal(f.singles.length,0);
});

test('receipt rejected renderer factory never acquired a renderer',async t=>{
  const f=await fixture(t,{singleRendererFactory:async()=>{throw Error('OWNED_FACTORY_REJECTION');}});
  await f.request({op:'bridge',report:report()});
  const receipt=await f.request(show({cleanupReceipt:true}));
  console.log('FACTORY_REJECTED_RECEIPT '+JSON.stringify(receipt));
  assert.deepEqual(receipt,{ok:true,shown:false,cleanup:'no_owned'});
  assert.deepEqual(await f.manager.close(),{cleanupFailed:false});
});

test('capacity original total sixteen socket bound remains',async t=>{
  const f=await fixture(t);const owned=[];
  try {
    for(let i=0;i<16;i++){
      const socket=net.createConnection(f.endpoint);owned.push(socket);
      socket.on('error',()=>{});
      await new Promise(r=>socket.once('connect',r));socket.write('{');await delay(3);
    }
    await assert.rejects(f.request({op:'ping'}));
    owned.forEach(s=>s.destroy());await delay(30);
    assert.deepEqual(await f.request({op:'ping'}),{ok:true});
  }finally{owned.forEach(s=>s.destroy());}
});

for (const mode of ['confirmed','failed','unknown']) test('receipt initial failed Shown '+mode,async t=>{
  const f=await fixture(t,{singleRendererFactory:async()=>({shown:Promise.resolve(false),write(){},
    async close(){return mode==='unknown'?undefined:{cleanupFailed:mode==='failed'};}})});
  await f.request({op:'bridge',report:report()});
  const receipt=await f.request(show({cleanupReceipt:true}));
  console.log('INITIAL_RECEIPT '+mode+' '+JSON.stringify(receipt));
  assert.deepEqual(receipt,{ok:true,shown:false,cleanup:mode==='confirmed'?'confirmed':'unconfirmed'});
  const closed=await f.manager.close();
  console.log('INITIAL_MANAGER_CLOSE '+mode+' '+JSON.stringify(closed));
  assert.equal(closed.cleanupFailed,mode!=='confirmed');
});

for(const mode of ['confirmed','failed','unknown','hung'])test('receipt old generation barrier '+mode,async t=>{
  let created=0,release,closeEntered=false;
  const windows=[];
  const f=await fixture(t,{singleRendererFactory:async()=>{
    const index=created++;
    const w={shown:index===0?new Promise(()=>{}):Promise.resolve(true),closes:0,write(){},close(){
      this.closes++;
      if(index===0){closeEntered=true;return new Promise(r=>release=r);}
      return Promise.resolve({cleanupFailed:false});
    }};windows.push(w);return w;
  }});
  try {
    await f.request({op:'bridge',report:report()});
    const abort=new AbortController();
    const old=requestManager(show({cleanupReceipt:true,deadline:Date.now()+10000}),{endpoint:f.endpoint,timeoutMs:11000,signal:abort.signal});
    while(!created)await delay(2);abort.abort();
    while(!closeEntered)await delay(2);
    const next=requestManager(show({cleanupReceipt:true,deadline:Date.now()+10000}),{endpoint:f.endpoint,timeoutMs:11000});
    await delay(25);
    assert.equal(created,1,'next generation waits for owned cleanup');
    if(mode!=='hung')release(mode==='unknown'?undefined:{cleanupFailed:mode==='failed'});
    const receipt=await old,result=await next;
    console.log('GENERATION '+mode+' '+JSON.stringify({receipt,result,created,closes:windows.map(w=>w.closes)}));
    assert.equal(receipt.cleanup,mode==='confirmed'?'confirmed':'unconfirmed');
    assert.equal(result.shown,mode==='confirmed');
    assert.equal(created,mode==='confirmed'?2:1);
    assert.equal(windows[1]?.closes??0,0,'old waiter never closes replacement');
  }finally{release?.({cleanupFailed:mode!=='confirmed'});console.log('GENERATION_CLOSE '+mode+' '+JSON.stringify(await f.manager.close()));}
});

for (const mode of ['confirmed','failed','unknown','hung']) test('late reclaim receipt '+mode, async t=>{
  let now=new Date(),release,releasing=false,created=0,first,entered=false,finished=false,last;
  const directory=await mkdtemp(new URL('late-reclaim-',cache));
  let source=await readFile(new URL('../src/multi-chat-manager.mjs',import.meta.url),'utf8');
  source=source.replace('candidate.session.reclaim()','globalThis.__lateReclaim(candidate.session)');
  for(const name of ['multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs','status-window.mjs'])
    source=source.replaceAll("'./"+name+"'",JSON.stringify(new URL('../src/'+name,import.meta.url).href));
  const modulePath=path.join(directory,'manager.mjs');await writeFile(modulePath,source);
  globalThis.__lateReclaim=session=>{entered=true;return session.reclaim().finally(()=>{finished=true;});};
  const f=await fixture(t,{managerFactory:(await import(pathToFileURL(modulePath).href)).createManager,clock:()=>now,singleWindowOptions:{preferenceDirectory:directory},
    singleRendererFactory:async options=>{const index=created++;if(index===0)first=options;
      return {shown:Promise.resolve(true),write(){},close(){return index===0&&!releasing?
        new Promise(r=>release=r):Promise.resolve({cleanupFailed:false});}};}});
  try {
    for(let i=0;i<16;i++) {
      const id=randomUUID(),at=now.toISOString();
      last={id,at};
      await f.request({op:'bridge',report:report({threadId:id,startedAt:at,sentAt:at})});
      assert.equal((await f.request(show({threadId:id}))).shown,true);
      if(i===0) {
        first.onUserClose();
        while(!release)await delay(2);
        const preference=path.join(directory,id+'.json'),until=performance.now()+1000;
        while(!JSON.parse(await readFile(preference,'utf8')).hidden){
          assert.ok(performance.now()<until,'user-close preference is persisted');
          await delay(5);
        }
      }
      now=new Date(now.getTime()+300001);
    }
    const newcomer=randomUUID(),at=now.toISOString();
    await f.request({op:'bridge',report:report({threadId:newcomer,startedAt:at,sentAt:at})});
    const abort=new AbortController();
    const pending=requestManager(show({threadId:newcomer,deadline:Date.now()+500}),{endpoint:f.endpoint,timeoutMs:700,signal:abort.signal}).catch(()=>({shown:false}));
    while(!entered)await delay(2);assert.equal(finished,false,'real reclaim must still be pending');abort.abort();await pending;
    assert.equal(created,16);
    assert.equal(finished,false,'cancelled caller returns before owned reclaim settles');
    await f.request({op:'bridge',report:report({threadId:last.id,sequence:2,startedAt:last.at,sentAt:now.toISOString()})});
    assert.equal((await f.request(show({threadId:last.id,sequence:2}))).shown,true,'independent caller proves queue advanced before late receipt');
    if(mode!=='hung')release(mode==='unknown'?undefined:{cleanupFailed:mode!=='confirmed'});
    await delay(30);
    const result=await f.request(show({threadId:newcomer,deadline:Date.now()+150})).catch(()=>({shown:false}));
    console.log('LATE_RECLAIM '+mode+' '+JSON.stringify(result));
    assert.equal(result.shown,mode==='confirmed');assert.equal(created,mode==='confirmed'?17:16);
  } finally {releasing=true;release?.({cleanupFailed:mode!=='confirmed'});await f.manager.close();delete globalThis.__lateReclaim;}
});

test('mandatory reply boundary: expiry after Shown resolution never replies true',async t=>{
  let now=new Date(); const initial=now;
  const f=await fixture(t,{clock:()=>now,singleRendererFactory:async()=>({
    shown:{then(resolve){resolve(true);queueMicrotask(()=>{now=new Date(initial.getTime()+15001);});}},
    write(){},async close(){return {cleanupFailed:false};}
  })});
  await f.request({op:'bridge',report:report({sentAt:initial.toISOString(),startedAt:initial.toISOString()})});
  assert.deepEqual(await f.request(show()),{ok:true,shown:false});
});

for(const limit of ['thread','instance','global'])test('mandatory pressure '+limit+': rejected competitor affects all hosted chats and expires',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let now=new Date(); const at=now.toISOString();
  const f=await fixture(t,{clock:()=>now,singleWindowOptions:{preferenceDirectory:await mkdtemp(new URL('task2-pref-',cache)),statusRefreshIntervalMs:5}});
  const base=report({startedAt:at,sentAt:at,state:'responsive',lastConfirmedAt:at,referenceState:'verified',lastReferenceAt:at});
  const ids=Array.from({length:17},()=>randomUUID());
  const accepted=[];
  const count=limit==='global'?64:16;
  for(let i=0;i<count;i++){
    const r={...base,threadId:limit==='thread'?ids[i]:ids[Math.floor(i/16)],instanceId:randomUUID()};
    accepted.push(r);assert.equal((await f.request({op:'bridge',report:r})).ok,true);
  }
  // A separate single active chat is needed for the global case; end all but one per group.
  if(limit!=='thread')for(const r of accepted.filter((_,i)=>i%16!==0))
    await f.request({op:'bridge',report:{...r,sequence:2,state:'ended',referenceState:'unverified'}});
  const targets=limit==='thread'?accepted.slice(0,2):accepted.filter((_,i)=>i%16===0).slice(0,2);
  for(const r of targets)assert.equal((await f.request(show({threadId:r.threadId,instanceId:r.instanceId}))).shown,true);
  const rejected={...base,threadId:limit==='thread'?ids[16]:limit==='global'?ids[4]:ids[0],instanceId:randomUUID()};
  assert.equal((await f.request({op:'bridge',report:rejected})).ok,false);
  t.mock.timers.tick(5);
  for(const w of f.singles){assert.equal(w.writes.at(-1).bridge.state,'unverified');assert.equal(w.writes.at(-1).bridge.referenceState,'unverified');}
  now=new Date(now.getTime()+15001);
  for(const r of targets)await f.request({op:'bridge',report:{...r,sequence:3,sentAt:now.toISOString(),lastConfirmedAt:now.toISOString(),lastReferenceAt:now.toISOString()}});
  t.mock.timers.tick(5);
  for(const w of f.singles)assert.equal(w.writes.at(-1).bridge.state,'responsive');
  await f.manager.close();
  t.mock.timers.reset();
});

test('mandatory rollover: 17th distinct accepted chat reclaims only confirmed hidden idle windows',async t=>{
  let now=new Date(); const f=await fixture(t,{clock:()=>now});
  for(let i=0;i<19;i++){
    const id=randomUUID(), at=now.toISOString();
    await f.request({op:'bridge',report:report({threadId:id,startedAt:at,sentAt:at})});
    assert.equal((await f.request(show({threadId:id}))).shown,true,'distinct chat '+(i+1));
    f.singles.at(-1).onUserClose();
    await delay(10);
    now=new Date(now.getTime()+300001);
  }
  assert.equal(f.singles.length,19);
});

for(const failure of ['hide','cleanup','hang'])test('mandatory rollover fence '+failure+' survives a 17th chat and blocks reconstruction',async t=>{
  let now=new Date(), failId, calls=0, release;
  const directory=await mkdtemp(new URL('task2-pref-',cache));
  const f=await fixture(t,{clock:()=>now,singleWindowOptions:{preferenceDirectory:directory,
    preferenceFactory(options){const p=createWindowPreference(options);return {...p,hide(g){return options.threadId===failId && failure==='hide'?Promise.reject(Error('private must be redacted')):p.hide(g);}};}},
    singleRendererFactory:async options=>{
      const id=calls++; const r={...options,shown:Promise.resolve(true),write(){},async close(){
        if(id===0 && failure==='hang')return new Promise(r=>{release=r;});
        return {cleanupFailed:id===0 && failure==='cleanup'};
      }}; f.singles.push(r); return r;
    }});
  for(let i=0;i<17;i++){
    const id=randomUUID();if(i===0)failId=id; const at=now.toISOString();
    assert.equal((await f.request({op:'bridge',report:report({threadId:id,startedAt:at,sentAt:at})})).ok,true);
    const result=await requestManager(show({threadId:id,deadline:Date.now()+15000}),{endpoint:f.endpoint,timeoutMs:16000});
    assert.equal(result.shown,true);
    f.singles.at(-1).onUserClose();await delay(10);
    now=new Date(now.getTime()+300001);
  }
  // The failed identity is still fenced even though other clean entries rolled over.
  const at=now.toISOString();await f.request({op:'bridge',report:report({threadId:failId,instanceId:randomUUID(),startedAt:at,sentAt:at})});
  const before=calls;
  // Route with the exact newly accepted identity, independent of display shape.
  const iid=randomUUID();await f.request({op:'bridge',report:report({threadId:failId,instanceId:iid,startedAt:at,sentAt:at})});
  assert.equal((await f.request(show({threadId:failId,instanceId:iid}))).shown,false);
  assert.equal(calls,before);
  release?.({cleanupFailed:false});
});

test('mandatory capacity: 16 live shared windows cannot be evicted by concurrent new chats',async t=>{
  let now=new Date();const f=await fixture(t,{clock:()=>now});
  for(let i=0;i<16;i++){
    const id=randomUUID(),at=now.toISOString();
    await f.request({op:'bridge',report:report({threadId:id,startedAt:at,sentAt:at})});
    assert.equal((await f.request(show({threadId:id}))).shown,true);
    now=new Date(now.getTime()+300001);
  }
  const ids=[randomUUID(),randomUUID()];
  for(const id of ids)await f.request({op:'bridge',report:report({threadId:id,startedAt:now.toISOString(),sentAt:now.toISOString()})});
  const results=await Promise.all(ids.map(id=>f.request(show({threadId:id}))));
  assert.deepEqual(results,[{ok:true,shown:false},{ok:true,shown:false}]);
  assert.equal(f.singles.length,16);assert.ok(f.singles.every(w=>w.closes===0));
});

test('mandatory hide failure is observable even when persistence promise settles',async t=>{
  let options;const diagnostics=[];
  const preferenceDirectory=await mkdtemp(new URL('task2-hide-',cache));
  let factory=createStatusWindowSession;
  if(process.env.ATC_MANDATORY_BASELINE==='1'){
    const dir=await mkdtemp(new URL('task2-hide-control-',cache));
    let source=await readFile(new URL('../.cache/task2-mandatory-followup-83cbf158c9bb410a9a46a779360b8516/baseline/src/status-window.mjs',import.meta.url),'utf8');
    for(const name of ['codex-observer.mjs','bridge-state.mjs','adoption-projection.mjs','status-window-preference.mjs'])
      source=source.replaceAll('./'+name,new URL('../src/'+name,import.meta.url).href);
    const entry=path.join(dir,'status.mjs');await writeFile(entry,source);
    factory=(await import(pathToFileURL(entry).href)).createStatusWindowSession;
  }
  const session=factory({threadId,desktopMode:true,observeHost:false,preferenceDirectory,
    onDiagnostic:value=>diagnostics.push(value),
    rendererFactory:async o=>{options=o;return {shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}};}});
  t.after(()=>session.close());
  assert.equal((await session.showStatusWindow()).shown,true);
  await writeFile(path.join(preferenceDirectory,threadId+'.json'),'secret malformed record');
  options.onUserClose();
  for(let i=0;i<100&&!diagnostics.length;i++)await delay(2);
  assert.ok(diagnostics.length,'real hide failure diagnosed');
  assert.equal((await session.close()).cleanupFailed,true);
  assert.equal((await session.showStatusWindow()).shown,false);
  assert.equal(await session.reclaim(),false);
  assert.ok(diagnostics.every(x=>!x.includes('secret')));
});

for(const ending of [false,true])test('mandatory exact IPC reply interleaving ended='+ending,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const directory=await mkdtemp(new URL('task2-boundary-',cache));
  const sourceURL=process.env.ATC_MANDATORY_BASELINE==='1'
    ? new URL('../.cache/task2-mandatory-followup-83cbf158c9bb410a9a46a779360b8516/baseline/src/multi-chat-manager.mjs',import.meta.url)
    : new URL('../src/multi-chat-manager.mjs',import.meta.url);
  let source=await readFile(sourceURL,'utf8');
  // Owned instrumentation adds only a scheduling barrier immediately after the
  // real opening promise resolves. All IPC parsing/state/reply logic stays real.
  const anchor='result = await showSingle(message,caller.signal);';
  assert.equal(source.split(anchor).length,2);
  source=source.replace(anchor,anchor+' await globalThis.__atcOwnedReplyBarrier(message,result);');
  for(const name of ['multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs','status-window.mjs'])
    source=source.replaceAll("'./"+name+"'",JSON.stringify(new URL('../src/'+name,import.meta.url).href));
  const entry=path.join(directory,'manager.mjs');await writeFile(entry,source);
  const controlled=await import(pathToFileURL(entry).href);
  const f=await fixture(t,{managerFactory:controlled.createManager});
  const r=report();let sawShown=false;
  globalThis.__atcOwnedReplyBarrier=async (message,result)=>{
    sawShown=result.shown===true;
    if(ending)assert.equal((await f.request({op:'bridge',report:{...r,sequence:2,state:'ended'}})).ok,true);
  };
  try {
    await f.request({op:'bridge',report:r});
    assert.deepEqual(await f.request(show()),{ok:true,shown:!ending});
    assert.equal(sawShown,true,'barrier runs after real opening result');
    assert.equal(f.singles[0].closes,0,'reply revalidation never closes the shared shown window');
  } finally {await f.manager.close();delete globalThis.__atcOwnedReplyBarrier;t.mock.timers.reset();}
});

test('mandatory concurrent rollover waits for successful hide and coalesces the replacement slot',async t=>{
  let now=new Date(), hiddenId, releaseHide, hideEntered=false;
  const directory=await mkdtemp(new URL('task2-pref-',cache));
  const f=await fixture(t,{clock:()=>now,singleWindowOptions:{preferenceDirectory:directory,
    preferenceFactory(options){const p=createWindowPreference(options);return {...p,async hide(g){
      if(options.threadId===hiddenId){hideEntered=true;await new Promise(r=>{releaseHide=r;});}
      return p.hide(g);
    }};}}});
  for(let i=0;i<16;i++){
    const id=randomUUID();if(i===0)hiddenId=id;
    await f.request({op:'bridge',report:report({threadId:id,startedAt:now.toISOString(),sentAt:now.toISOString()})});
    assert.equal((await f.request(show({threadId:id}))).shown,true);
    now=new Date(now.getTime()+300001);
  }
  f.singles[0].onUserClose();while(!hideEntered)await delay(2);
  const id=randomUUID();await f.request({op:'bridge',report:report({threadId:id,startedAt:now.toISOString(),sentAt:now.toISOString()})});
  const requests=[f.request(show({threadId:id})),f.request(show({threadId:id}))];
  await delay(20);assert.equal(f.singles.length,16,'no replacement before persistence acknowledgement');
  releaseHide();
  assert.deepEqual(await Promise.all(requests),[{ok:true,shown:true},{ok:true,shown:true}]);
  assert.equal(f.singles.length,17,'one replacement shared by both callers');
  assert.ok(f.singles.slice(1,16).every(w=>w.closes===0));
  assert.equal(JSON.parse(await readFile(path.join(directory,hiddenId+'.json'),'utf8')).hidden,true);
});

test('mandatory full capacity retains pending coalesced waiters and their shared window',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let now=new Date(),created=0,release,entered=false;
  const f=await fixture(t,{clock:()=>now,singleRendererFactory:async()=>{
    created++;return {shown:created===16?new Promise(r=>{entered=true;release=r;}):Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}};
  }});
  try{
    for(let i=0;i<15;i++){
      const id=randomUUID();await f.request({op:'bridge',report:report({threadId:id,startedAt:now.toISOString(),sentAt:now.toISOString()})});
      assert.equal((await f.request(show({threadId:id}))).shown,true);now=new Date(now.getTime()+300001);
    }
    const id=randomUUID(),r=report({threadId:id,startedAt:now.toISOString(),sentAt:now.toISOString()});
    await f.request({op:'bridge',report:r});
    const a=f.request(show({threadId:id})),b=f.request(show({threadId:id}));
    while(!entered)await delay(2);await delay(10);
    now=new Date(now.getTime()+300001);
    const next=randomUUID();await f.request({op:'bridge',report:report({threadId:next,startedAt:now.toISOString(),sentAt:now.toISOString()})});
    assert.deepEqual(await f.request(show({threadId:next})),{ok:true,shown:false});assert.equal(created,16);
    await f.request({op:'bridge',report:{...r,sequence:2,sentAt:now.toISOString()}});
    release(true);assert.deepEqual(await Promise.all([a,b]),[{ok:true,shown:true},{ok:true,shown:true}]);
    assert.equal(created,16);
  }finally{await f.manager.close();t.mock.timers.reset();}
});

for(const closeMode of ['confirmed','failed','hung','unknown'])test('mandatory cancellation '+closeMode+' is bounded and never proves child exit from EOF',async t=>{
  let entered=false,signal,closeCalls=0,releaseClose,created=0,releasing=false;
  const directory=await mkdtemp(new URL('task2-confirm-',cache));
  let managerFactory=createManager;
  if(process.env.ATC_OWNED_CONFIRMATION_RED==='1'){
    let source=await readFile(new URL('../src/multi-chat-manager.mjs',import.meta.url),'utf8');
    assert.equal(source.split('requireCleanupConfirmation:true').length,2);
    source=source.replace('requireCleanupConfirmation:true','requireCleanupConfirmation:false');
    for(const name of ['multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs','status-window.mjs'])
      source=source.replaceAll("'./"+name+"'",JSON.stringify(new URL('../src/'+name,import.meta.url).href));
    const entry=path.join(directory,'manager.mjs');await writeFile(entry,source);
    managerFactory=(await import(pathToFileURL(entry).href)).createManager;
  }
  const f=await fixture(t,{managerFactory,singleWindowOptions:{preferenceDirectory:directory,requireCleanupConfirmation:false},singleRendererFactory:async options=>{
    created++;entered=true;signal=options.signal;return {shown:created===1?new Promise(()=>{}):Promise.resolve(true),write(){},close(){
      closeCalls++;return closeMode==='hung'?(releasing?Promise.resolve({cleanupFailed:true}):new Promise(r=>{releaseClose=r;})):Promise.resolve(closeMode==='unknown'?undefined:{cleanupFailed:closeMode==='failed'});
    }};
  }});
  try {
  const r=report();await f.request({op:'bridge',report:r});
  const abort=new AbortController();const began=Date.now();
  const opening=requestManager(show({deadline:Date.now()+100}),{endpoint:f.endpoint,timeoutMs:150,signal:abort.signal}).catch(()=>({shown:false}));
  while(!entered)await delay(2);abort.abort();
  assert.equal((await opening).shown,false);assert.ok(Date.now()-began<1000);
  if(process.env.ATC_OWNED_SYNC_RED!=='1')for(let i=0;i<100&&!signal.aborted;i++)await delay(2);
  assert.equal(signal.aborted,true);assert.equal(closeCalls,1);
  if(closeMode==='hung' && process.env.ATC_OWNED_ASSERTION_RED==='1')
    assert.fail('owned deliberate assertion failure before release');
  // A canceled renderer has no Shown ACK. Its close result, not cancellation,
  // determines whether any later explicit reconstruction can be safe.
  const retry=requestManager(show({deadline:Date.now()+80}),{endpoint:f.endpoint,timeoutMs:120}).catch(()=>({shown:false}));
  assert.equal((await retry).shown,closeMode==='confirmed');
  assert.equal(created,closeMode==='confirmed'?2:1,'uncertain close does not permit a new renderer');
  releaseClose?.({cleanupFailed:true});
  if(closeMode!=='confirmed'){
    assert.equal((await f.request(show())).shown,false);
    assert.equal(created,1);
  }
  } finally {
    releasing=true;
    releaseClose?.({cleanupFailed:true});
    const outcome=await f.manager.close();
    console.log('CANCELLATION_CLEANUP '+closeMode+' '+JSON.stringify(outcome));
    assert.equal(outcome?.cleanupFailed,closeMode!=='confirmed');
  }
});
for(const cancellation of ['abort','deadline','early deadline callback'])test('allocation queue stops hung reclamation on '+cancellation,async t=>{
  const directory=await mkdtemp(new URL('task2-queue-',cache));
  let source=await readFile(process.env.ATC_OWNED_QUEUE_SOURCE ?? new URL('../src/multi-chat-manager.mjs',import.meta.url),'utf8');
  // Scheduling control wraps real reclaim, without changing eligibility or cleanup.
  const anchor='candidate.session.reclaim()';
  assert.equal(source.split(anchor).length,2);
  source=source.replace(anchor,'globalThis.__atcOwnedReclaim(candidate.session,id)');
  if(cancellation==='early deadline callback'){
    // Fire the timer while the wall clock still precedes the absolute deadline.
    const schedule='timer = setTimeout(abort, Math.max(1, message.deadline-Date.now()));';
    assert.ok(source.includes(schedule));
    source=source.replace(schedule,'globalThis.__atcOwnedDeadline=abort; '+schedule);
  }
  for(const name of ['multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs','status-window.mjs'])
    source=source.replaceAll("'./"+name+"'",JSON.stringify(new URL('../src/'+name,import.meta.url).href));
  const entry=path.join(directory,'manager.mjs');await writeFile(entry,source);
  const controlled=await import(pathToFileURL(entry).href);
  let now=new Date(),releasing=false;const scanned=[],releases=[],hideDone=new Map();
  const f=await fixture(t,{managerFactory:controlled.createManager,clock:()=>now,
    singleWindowOptions:{preferenceDirectory:directory,preferenceFactory(options){
      const p=createWindowPreference(options);
      return {...p,async hide(g){
        try {const result=await p.hide(g);hideDone.get(options.threadId)?.(result);return result;}
        catch(error){hideDone.get(options.threadId)?.(false);throw error;}
      }};
    }},singleRendererFactory:async options=>{
      const index=f.singles.length;
      const w={...options,shown:Promise.resolve(true),closes:0,write(){},close(){
        this.closes++;
        return index<2?(releasing?Promise.resolve({cleanupFailed:true}):new Promise(resolve=>{releases[index]=resolve;})):Promise.resolve({cleanupFailed:false});
      }};f.singles.push(w);return w;
    }});
  const ids=[],reports=[];
  globalThis.__atcOwnedReclaim=async(session,id)=>{
    scanned.push(id);
    return session.reclaim();
  };
  try{
    for(let i=0;i<16;i++){
      const id=randomUUID();ids.push(id);
      const r=report({threadId:id,startedAt:now.toISOString(),sentAt:now.toISOString()});reports.push(r);
      assert.equal((await f.request({op:'bridge',report:r})).ok,true);
      assert.equal((await f.request(show({threadId:id}))).shown,true);
      if(i<2){
        const persisted=new Promise(resolve=>hideDone.set(id,resolve));
        f.singles.at(-1).onUserClose();
        // Wait for the real writer's ACK before opening its destination on Windows.
        let timer;
        try {assert.equal(await Promise.race([persisted,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),1000);})]),true);}
        finally {clearTimeout(timer);}
        assert.equal(JSON.parse(await readFile(path.join(directory,id+'.json'),'utf8')).hidden,true);
      }
      now=new Date(now.getTime()+300001);
    }
    // Refresh an existing visible chat for the later independent caller.
    const at=now.toISOString();
    assert.equal((await f.request({op:'bridge',report:{...reports[15],sequence:2,sentAt:at}})).ok,true);
    const newcomer=randomUUID();
    await f.request({op:'bridge',report:report({threadId:newcomer,startedAt:at,sentAt:at})});
    const abort=new AbortController(),began=Date.now();
    const pending=requestManager(show({threadId:newcomer,deadline:Date.now()+(cancellation==='early deadline callback'?1500:300)}),
      {endpoint:f.endpoint,timeoutMs:600,signal:abort.signal}).then(value=>({value}),error=>({error:error.message}));
    for(let n=0;n<100 && !scanned.length;n++)await delay(2);
    assert.equal(scanned.length,1);
    assert.equal(typeof releases[0],'function');
    assert.equal(typeof releases[1],'function','second idle candidate also owns a hung close');
    if(cancellation==='abort')abort.abort();
    else if(cancellation==='early deadline callback')globalThis.__atcOwnedDeadline();
    else await delay(320);
    const later=requestManager(show({threadId:ids[15],sequence:2,deadline:Date.now()+800}),
      {endpoint:f.endpoint,timeoutMs:1000}).then(value=>({value}),error=>({error:error.message}));
    const result=await later;
    assert.deepEqual(result,{value:{ok:true,shown:true}},'another chat passes while owned reclaim stays hung');
    assert.ok(Date.now()-began<2000,'well inside original absolute 20 second budget');
    const cancelled=await pending;
    assert.notEqual(cancelled.value?.shown,true);
    assert.equal(scanned.length,1,'cancelled caller never scans the second hung candidate');
    assert.equal(f.singles.length,16,'cancelled caller creates no renderer');
    releases[0]({cleanupFailed:true});await delay(20);
    assert.equal(scanned.length,1,'late reclamation cannot resume cancelled scan');
    assert.equal(f.singles.length,16);
    assert.ok(f.singles.slice(2).every(w=>w.closes===0),'visible windows untouched');
  }finally{
    releasing=true;
    for(const release of releases)release?.({cleanupFailed:true});
    console.log('QUEUE_CLEANUP '+cancellation+' '+JSON.stringify(await f.manager.close()));
    delete globalThis.__atcOwnedReclaim;
    delete globalThis.__atcOwnedDeadline;
  }
});

async function fixture(t, extra = {}) {
  await mkdir(cache,{recursive:true});
  const directory = await mkdtemp(new URL('task2-single-',cache));
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\atc-task2-${randomUUID()}` : path.join(directory,'ipc.sock');
  console.log('OWNED_ENDPOINT '+endpoint);
  const singles=[];
  const {managerFactory=createManager,...managerOptions}=extra;
  const manager = managerFactory({endpoint, singleWindowOptions:{preferenceDirectory:directory},
    rendererFactory:async()=>({shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}}),
    singleRendererFactory:async options=>{
      const r={...options,shown:Promise.resolve(true),writes:[],closes:0,
        write(value){this.writes.push(value);},async close(){this.closes++;return {cleanupFailed:false};}};
      singles.push(r);return r;
    },...managerOptions});
  await manager.start();
  t.after(async()=>{const outcome=await manager.close();console.log('OWNED_MANAGER_CLEANUP '+JSON.stringify(outcome));});
  return {manager,singles,endpoint,request:message=>requestManager(message,{endpoint,timeoutMs:2000})};
}

test('refusal: unknown, expired, ended and replayed routes never construct a window',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await f.request(show()),{ok:true,shown:false});
  const r=report();
  assert.deepEqual(await f.request({op:'bridge',report:r}),{ok:true});
  assert.deepEqual(await f.request({op:'bridge',report:r}),{ok:false,error:'invalid request'});
  assert.deepEqual(await f.request(show({instanceId:other})),{ok:true,shown:false});
  assert.deepEqual(await f.request({op:'bridge',report:{...r,sequence:2,state:'ended'}}),{ok:true});
  assert.deepEqual(await f.request(show()),{ok:true,shown:false});
  assert.deepEqual(await f.request({op:'bridge',report:{...r,sequence:3}}),{ok:false,error:'invalid request'});
  assert.deepEqual(await f.request(show({deadline:Date.now()-1})),{ok:false,error:'invalid request'});
  assert.equal(f.singles.length,0);
});

test('refusal: extra fields and malformed routing are strictly rejected, v1 stays exact',async t=>{
  const f=await fixture(t);
  for(const message of [show({threadId:'unknown'}),show({instanceId:'unknown'}),show({sequence:0}),show({token:'private'}),
    show({cleanupReceipt:false}),show({cleanupReceipt:'true'}),show({cleanupReceipt:true,extra:1}),{op:'display',threadId}])
    assert.deepEqual(await f.request(message),{ok:false,error:'invalid request'});
  assert.deepEqual(await f.request({op:'display'}),{ok:true});
  const {snapshot}=await f.request({op:'snapshot'});
  assert.deepEqual(Object.keys(snapshot).sort(),['kind','version','generatedAt','displayRequest','sessions','capacity'].sort());
  assert.equal(snapshot.version,1);assert.equal(f.singles.length,0);
});

test('cleanup receipt rejects unbounded or contradictory status shapes',async()=>{
  const directory=await mkdtemp(new URL('receipt-validation-',cache));
  const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-receipt-${randomUUID()}`:path.join(directory,'ipc.sock');
  let response;
  const server=net.createServer(socket=>{socket.on('error',()=>{});socket.once('data',()=>socket.end(JSON.stringify(response)+'\n'));});
  await new Promise(r=>server.listen(endpoint,r));
  try {
    for(response of [
      {ok:true,shown:false,cleanup:null},{ok:true,shown:false,cleanup:{}},
      {ok:true,shown:false,cleanup:'confirmed',extra:true},
      {ok:true,shown:true,cleanup:'confirmed'},
      {ok:true,shown:false,cleanup:'x'.repeat(1024)}
    ])await assert.rejects(requestManager(show({cleanupReceipt:true}),{endpoint}),/invalid response/);
  }finally {await new Promise(r=>server.close(r));}
});

test('refusal: expiration and a deadline clean late creation; uncertain cleanup fences rebuild',async t=>{
  let release,entered=false,closed=0;
  const f=await fixture(t,{singleRendererFactory:async()=>{entered=true;return new Promise(r=>{release=r;});}});
  await f.request({op:'bridge',report:report()});
  const opening=requestManager(show({deadline:Date.now()+80}),{endpoint:f.endpoint,timeoutMs:200}).catch(()=>null);
  while(!entered)await delay(2);
  await opening;
  release({shown:Promise.resolve(true),write(){assert.fail('late render prohibited');},async close(){closed++;return {cleanupFailed:false};}});
  for(let i=0;i<50&&!closed;i++)await delay(2);
  assert.equal(closed,1);
  assert.deepEqual(await f.request({op:'ping'}),{ok:true});
});

test('refusal: one caller cancels without cancelling another; last cancellation owns pending cleanup',async t=>{
  let release,entered=0,closed=0,signal;
  const f=await fixture(t,{singleRendererFactory:async options=>{entered++;signal=options.signal;
    return {shown:new Promise(r=>{release=r;}),write(){},async close(){closed++;return {cleanupFailed:false};}};
  }});
  await f.request({op:'bridge',report:report()});
  const a=new AbortController(),b=new AbortController();
  const first=requestManager(show(),{endpoint:f.endpoint,timeoutMs:1800,signal:a.signal}).catch(()=>null);
  const second=requestManager(show(),{endpoint:f.endpoint,timeoutMs:1800,signal:b.signal});
  while(!entered)await delay(2);await delay(20);a.abort();await first;await delay(15);
  assert.equal(signal.aborted,false);assert.equal(closed,0);assert.equal(entered,1);
  release(true);assert.deepEqual(await second,{ok:true,shown:true});
  assert.equal(closed,0,'displayed shared window survives waiter disconnect');
});

test('fresh all-instance seed, isolation, newer heartbeat, periodic expiry, and explicit reopen',async t=>{
  let now=new Date();const r=report({startedAt:now.toISOString(),sentAt:now.toISOString()});
  const f=await fixture(t,{clock:()=>now,singleWindowOptions:{
    preferenceDirectory:await mkdtemp(new URL('task2-pref-',cache)),statusRefreshIntervalMs:10,
    createObserver(){assert.fail('manager single window must not construct observer');}
  }});
  for(const value of [r,{...r,instanceId:other},{...r,threadId:other}])assert.deepEqual(await f.request({op:'bridge',report:value}),{ok:true});
  assert.deepEqual(await f.request({op:'bridge',report:{...r,sequence:2}}),{ok:true});
  assert.deepEqual(await f.request(show()),{ok:true,shown:true},'later accepted heartbeat retains acknowledged instance');
  const window=f.singles[0];assert.equal(f.singles.length,1);
  assert.equal(window.writes.at(-1).bridge.state,'multiple');
  assert.equal(window.writes.at(-1).observer.state,'unconnected');
  assert.equal(window.writes.at(-1).hostCurrent,null);assert.equal(window.writes.at(-1).current,null);
  now=new Date(now.getTime()+15001);await delay(35);
  assert.equal(window.writes.at(-1).bridge.state,'unverified');
  assert.deepEqual(await f.request(show()),{ok:true,shown:false},'expired instance cannot request display');
  now=new Date();
  const fresh={...r,sequence:3,sentAt:now.toISOString()};
  window.onUserClose();await delay(20);
  await f.request({op:'bridge',report:fresh});await delay(20);assert.equal(f.singles.length,1,'heartbeat never reopens');
  assert.deepEqual(await f.request(show()),{ok:true,shown:true});assert.equal(f.singles.length,2);
  f.singles[1].onUserClose();await delay(20);
  assert.deepEqual(await f.request(show()),{ok:true,shown:true});assert.equal(f.singles.length,3);
});

for(const ack of ['missing','false'])test('refusal: renderer '+ack+' Shown never reports visible',async t=>{
  let closes=0;
  const f=await fixture(t,{singleRendererFactory:async()=>({...(ack==='false'?{shown:Promise.resolve(false)}:{}),
    write(){},async close(){closes++;return {cleanupFailed:false};}})});
  await f.request({op:'bridge',report:report()});
  assert.deepEqual(await f.request(show()),{ok:true,shown:false});
  assert.equal(closes,1,'failed native acknowledgement reaps owned renderer');
});

test('refusal: oversized IPC frame and extra routing metadata never display',async t=>{
  const f=await fixture(t);
  const response=await new Promise((resolve,reject)=>{
    let data='';const socket=net.createConnection(f.endpoint);
    socket.on('connect',()=>socket.write(JSON.stringify(show({extra:'x'.repeat(17000)}))+'\n'));
    socket.on('data',chunk=>{data+=chunk;});socket.on('end',()=>resolve(JSON.parse(data)));socket.on('error',reject);
  });
  assert.deepEqual(response,{ok:false,error:'invalid request'});assert.equal(f.singles.length,0);
});

for(const reason of ['ended','disconnect','manager-close'])test('refusal: pending window aborts on '+reason+' and uncertain cleanup fences rebuild',async t=>{
  let release,entered=false,signal,closes=0;
  const f=await fixture(t,{singleRendererFactory:async options=>{
    entered=true;signal=options.signal;return new Promise(r=>{release=r;});
  }});
  const r=report();await f.request({op:'bridge',report:r});
  const abort=new AbortController();
  const opening=requestManager(show(),{endpoint:f.endpoint,signal:abort.signal,timeoutMs:2000}).catch(()=>null);
  while(!entered)await delay(2);
  let closing;
  if(reason==='ended')await f.request({op:'bridge',report:{...r,sequence:2,state:'ended'}});
  else if(reason==='disconnect')abort.abort();else closing=f.manager.close();
  await opening;
  for(let i=0;i<50&&!signal.aborted;i++)await delay(2);
  assert.equal(signal.aborted,true);
  release({shown:Promise.resolve(true),write(){assert.fail('cancelled generation never renders');},
    async close(){closes++;return {cleanupFailed:true};}});
  for(let i=0;i<50&&!closes;i++)await delay(2);await delay(10);
  assert.equal(closes,1);
  if(reason==='disconnect')assert.deepEqual(await f.request(show()),{ok:true,shown:false});
  if(closing)assert.equal((await closing).cleanupFailed,true);
});

for(const receipt of [false,true]) test('early claim cancellation cannot invalidate newer persisted user close receipt='+receipt,async t=>{
  let release,entered=false,calls=0,oldDone=false,newGeneration;
  const directory=await mkdtemp(new URL('early-claim-',cache));
  let managerFactory=createManager;
  if(process.env.ATC_EARLY_BASELINE){
    const mirror=await mkdtemp(new URL('early-mirror-',cache));
    const {copyFile}=await import('node:fs/promises');
    for(const name of ['multi-chat-manager.mjs','multi-chat-state.mjs','bridge-state.mjs','adoption-projection.mjs','status-window-preference.mjs','codex-observer.mjs','codex-trace.mjs','policy.mjs'])
      await copyFile(new URL('../src/'+name,import.meta.url),path.join(mirror,name));
    await copyFile(new URL('../.cache/receipt-capacity-20261117-increment/status-window.mjs',import.meta.url),path.join(mirror,'status-window.mjs'));
    assert.deepEqual(await readFile(path.join(mirror,'status-window.mjs')),
      await readFile(new URL('../.cache/receipt-capacity-20261117-increment/status-window.mjs',import.meta.url)));
    managerFactory=(await import(pathToFileURL(path.join(mirror,'multi-chat-manager.mjs')).href)).createManager;
  }
  const f=await fixture(t,{managerFactory,singleWindowOptions:{preferenceDirectory:directory,
    preferenceFactory(options){const real=createWindowPreference(options);return {...real,async claim(...args){
      if(calls++===0){entered=true;await new Promise(r=>release=r);try{return await real.claim(...args);}finally{oldDone=true;}}
      const result=await real.claim(...args);if(options.threadId===threadId)newGeneration=result.generation;return result;
    }};}}});
  const abort=new AbortController();
  try{
    await f.request({op:'bridge',report:report()});
    let oldSettled=false;
    const old=requestManager(show({deadline:Date.now()+8000,...(receipt?{cleanupReceipt:true}:{})}),{endpoint:f.endpoint,timeoutMs:8500,signal:abort.signal}).catch(()=>null).finally(()=>{oldSettled=true;});
    for(let i=0;i<100&&!entered;i++)await delay(5);assert.equal(entered,true);
    const newInstance=randomUUID();
    await f.request({op:'bridge',report:report({instanceId:newInstance})});
    abort.abort();if(!receipt){await old;await delay(30);}
    const next=f.request(show({instanceId:newInstance}));
    if(receipt)assert.equal(oldSettled,false,'new live instance requests while old response is pending');
    assert.equal((await next).shown,true);
    const newest=f.singles.at(-1);assert.equal(f.singles.length,1);
    const unrelated=randomUUID();
    // Advance only this unrelated synthetic chat through the real preference API.
    const unrelatedPreference=createWindowPreference({threadId:unrelated,directory});
    await unrelatedPreference.claim(true);
    await unrelatedPreference.claim(true);
    await f.request({op:'bridge',report:report({threadId:unrelated})});
    assert.equal((await f.request(show({threadId:unrelated}))).shown,true,'unrelated chat works while old claim remains hung');
    assert.equal(oldDone,false);
    release();await old;for(let i=0;i<100&&!oldDone;i++)await delay(5);
    assert.equal(oldDone,true);await delay(20);assert.equal(newest.closes,0,'old waiter never closes newer renderer');
    assert.equal(f.singles.length,2,'cancelled claim never creates a late renderer');
    console.log('SIMULATED user-close callback on new renderer');newest.onUserClose();
    await delay(80);assert.deepEqual(await f.manager.close(),{cleanupFailed:false});
    const persisted=JSON.parse(await readFile(path.join(directory,threadId+'.json'),'utf8'));
    console.log('REAL_PREFERENCE '+JSON.stringify({receipt,newGeneration,persisted}));
    assert.equal(persisted.hidden,true);assert.equal(persisted.generation,newGeneration);
    let reopened=0;
    const reconnect=createStatusWindowSession({threadId,preferenceDirectory:directory,rendererFactory:async()=>{reopened++;return {shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}};}});
    try{assert.deepEqual(await reconnect.start(),{shown:false},'new generation hide must persist after old claim releases');assert.equal(reopened,0);
      assert.deepEqual(await reconnect.showStatusWindow(),{shown:true});assert.equal(reopened,1);
      const visible=JSON.parse(await readFile(path.join(directory,threadId+'.json'),'utf8'));
      assert.equal(visible.hidden,false);assert.equal(visible.generation,newGeneration+1);
    }
    finally{await reconnect.close();}
  }finally{release?.();await f.manager.close();}
});
