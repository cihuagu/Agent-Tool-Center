import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {createManager, requestManager, confirmDisplay} from '../src/multi-chat-manager.mjs';
import {launchManager} from '../src/launch-multi-chat-manager.mjs';
import {EventEmitter} from 'node:events';
import {performance} from 'node:perf_hooks';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return {promise, resolve}; };
const endpoint = () => process.platform === 'win32' ? `\\\\.\\pipe\\atc-budget-${randomUUID()}` : path.resolve('.cache', `${randomUUID()}.sock`);
async function until(check) { const end = Date.now()+4000; while (!check()) { assert.ok(Date.now()<end,'entry barrier deadline'); await sleep(2); } }

for (const route of ['server','client','secondary']) test(`two independent budgets: ${route}`, async () => {
  const address=endpoint(), cleaning=deferred(), shown=deferred();
  let options, count=0, entered=false, created=false;
  const began=Date.now(), events=[];
  const mark=name=>events.push({name,ms:Date.now()-began});
  // Each phase fits 400ms, while their combined duration exceeds that budget.
  const lifecycle=400;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:lifecycle,rendererFactory:async o=>{
    options=o; count++; if(count===2){created=true;mark('new_renderer_enter');}
    return {shown:count===1?Promise.resolve(true):shown.promise,write(){},async close(){
      if(count===1){entered=true;mark('cleanup_enter');await cleaning.promise;mark('cleanup_exit');}
      return {cleanupFailed:false};
    }};
  }});
  const secondary=createManager({endpoint:address,lifecycleTimeoutMs:400,rendererFactory:()=>assert.fail('secondary factory')});
  let result;
  try {
    assert.equal((await manager.start({confirm:true})).display,'shown'); options.onClose();
    await until(()=>entered);
    result=route==='server'?requestManager({op:'display_confirmed'},{endpoint:address,timeoutMs:2500}).then(r=>r.display):
      route==='client'?confirmDisplay({endpoint:address}):secondary.start({confirm:true}).then(r=>r.display);
    await until(()=>manager.snapshot().displayRequest===1);mark('request_accepted');
    await sleep(250);cleaning.resolve();await until(()=>created);
    await sleep(250);shown.resolve(true);mark('shown_release');
    assert.equal(await result,'shown');assert.equal(count,2);assert.equal(manager.getDisplayStatus().available,true);
  } finally {cleaning.resolve();shown.resolve(false);await result;await secondary.close();console.log('BUDGET_TIMING '+JSON.stringify({route,events,cleanup:await manager.close()}));}
});

test('explicit timeout is passed unchanged to the request',async()=>{
  const calls=[];
  assert.equal(await confirmDisplay({timeoutMs:400,request:async(message,options)=>{
    calls.push({op:message.op,timeoutMs:options.timeoutMs});return {ok:true,display:'unconfirmed'};
  }}),'unconfirmed');
  assert.deepEqual(calls,[{op:'display_confirmed',timeoutMs:400}]);
});

test('default total budget is fixed and explicit legacy fallback uses only remaining time',async()=>{
  let defaultTimeout;
  await confirmDisplay({request:async(_message,options)=>{defaultTimeout=options.timeoutMs;return {ok:true,display:'user_closed'};}});
  assert.equal(defaultTimeout,27500);
  const calls=[],began=performance.now();
  assert.equal(await confirmDisplay({timeoutMs:400,request:async(message,options)=>{
    calls.push({op:message.op,ms:options.timeoutMs});
    if(message.op==='display_confirmed'){await sleep(120);return {ok:false,error:'invalid request'};}
    assert.ok(options.timeoutMs>0&&options.timeoutMs<=280);
    assert.ok(performance.now()-began+options.timeoutMs<=405);
    return {ok:true};
  }}),'unconfirmed');
  assert.equal(calls.length,2);assert.equal(calls[0].ms,400);assert.equal(calls[1].op,'display');
  await assert.rejects(confirmDisplay({timeoutMs:27501}),/invalid confirmation timeout/);
});

for(const survivor of [false,true])test(`explicit IPC deadline preserves late Shown ownership: survivor=${survivor}`,async()=>{
  const address=endpoint(),shown=deferred();let options,count=0,closes=0;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:1200,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):shown.promise,write(){},async close(){closes++;return {cleanupFailed:false};}};
  }});
  let short,long;
  try{
    await manager.start();options.onClose();
    const began=performance.now();short=confirmDisplay({endpoint:address,timeoutMs:400});
    await until(()=>count===2);
    if(survivor){long=confirmDisplay({endpoint:address,timeoutMs:1500});await until(()=>manager.snapshot().displayRequest===2);}
    const result=await short,elapsed=performance.now()-began;
    console.log('EXPLICIT_DEADLINE '+JSON.stringify({survivor,result,elapsed}));
    assert.equal(result,'unconfirmed');assert.ok(elapsed>=350&&elapsed<800,`400ms deadline elapsed ${elapsed}`);
    if(!survivor)await until(()=>closes===2);
    shown.resolve(true);
    if(survivor){assert.equal(await long,'shown');assert.equal(closes,1);
      assert.equal(await confirmDisplay({endpoint:address,timeoutMs:400}),'shown');assert.equal(closes,1);
    }
    await sleep(30);assert.equal(manager.getDisplayStatus().available,survivor);assert.equal(count,2);
  }finally{shown.resolve(false);await Promise.allSettled([short,long]);assert.deepEqual(await manager.close(),{cleanupFailed:false});}
});

for(const mode of ['failed','unknown','hung'])test(`confirmation cleanup fence: ${mode}`,async()=>{
  const address=endpoint();let options,count=0;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:80,rendererFactory:async o=>{
    options=o;count++;return {shown:Promise.resolve(true),write(){},close:()=>mode==='hung'?new Promise(()=>{}):Promise.resolve(mode==='unknown'?undefined:{cleanupFailed:true})};
  }});
  try {
    await manager.start({confirm:true});options.onClose();
    assert.equal(await confirmDisplay({endpoint:address,timeoutMs:80}),'unconfirmed');
    assert.equal(count,1);assert.equal(manager.getDisplayStatus().cleanupFailed,true);
  } finally {assert.deepEqual(await manager.close(),{cleanupFailed:true});}
});

test('supervisor covers total confirmation and IPC without extending renderer lifetime',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const child=new EventEmitter();child.connected=true;child.disconnect=()=>child.connected=false;child.unref=()=>{};
  const result=launchManager({forkWorker:()=>child});
  t.mock.timers.tick(27500);child.emit('message',{display:'shown'});
  assert.equal(await result,0);
});

test('all mixed confirmations enter one recovery before renderer timeout',async()=>{
  const address=endpoint(),cleaning=deferred(),shown=deferred();let options,count=0,entered=false,closes=0;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:500,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):shown.promise,write(){},async close(){closes++;if(closes===1){entered=true;await cleaning.promise;}return {cleanupFailed:false};}};
  }});
  const pending=[];
  try {
    await manager.start();options.onClose();await until(()=>entered);
    for(let i=0;i<6;i++){pending.push(requestManager({op:'display_confirmed'},{endpoint:address,timeoutMs:2500}));await until(()=>manager.snapshot().displayRequest===i+1);}
    await until(()=>manager.snapshot().displayRequest===6);
    console.log('MIXED_ENTRY '+JSON.stringify({accepted:6,count,phase:'cleanup'}));
    assert.equal(count,1);cleaning.resolve();await until(()=>count===2);
    for(const result of await Promise.all(pending))assert.equal(result.display,'unconfirmed');
    shown.resolve(true);await sleep(30);
    assert.equal(count,2);assert.equal(closes,2);assert.equal(manager.getDisplayStatus().available,false);
    console.log('MIXED_EXIT '+JSON.stringify({accepted:6,count,closes}));
  } finally {cleaning.resolve();shown.resolve(false);await Promise.allSettled(pending);assert.deepEqual(await manager.close(),{cleanupFailed:false});}
});
