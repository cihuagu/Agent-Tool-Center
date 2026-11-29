import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createManager, requestManager } from '../src/multi-chat-manager.mjs';
import { createMultiChatState } from '../src/multi-chat-state.mjs';
import { createStatusProjection } from '../src/status-window.mjs';

// All events, UUIDs, IPC and renderer callbacks in this file are SIMULATED.
async function fixture(t) {
  const directory=await mkdtemp(new URL('../.cache/hook-owned-',import.meta.url));
  const endpoint=process.platform==='win32'?`\\\\.\\pipe\\atc-hook-owned-${randomUUID()}`:path.join(directory,'ipc.sock');
  let now=new Date();
  const threadId=randomUUID(), turnId=randomUUID(), windows=[];
  let instanceId=randomUUID();
  let startedAt=now.toISOString();
  const manager=createManager({endpoint,clock:()=>now,
    rendererFactory:async()=>({shown:Promise.resolve(true),write(){},async close(){return {cleanupFailed:false};}}),
    singleWindowOptions:{preferenceDirectory:directory,statusRefreshIntervalMs:10,
      createObserver(){assert.fail('must not start app-server observer');}},
    singleRendererFactory:async options=>{
      const value={...options,writes:[],shown:Promise.resolve(true),write(v){this.writes.push(v);},
        async close(){return {cleanupFailed:false};}}; windows.push(value);return value;
    }});
  await manager.start();
  t.after(async()=>assert.deepEqual(await manager.close(),{cleanupFailed:false}));
  const request=message=>requestManager(message,{endpoint,timeoutMs:2000});
  let sequence=0;
  const bridge=(state='unverified')=>request({op:'bridge',report:{threadId,instanceId,sequence:++sequence,
    startedAt,sentAt:now.toISOString(),state,lastConfirmedAt:null,
    referenceState:'unverified',lastReferenceAt:null}});
  const show=()=>request({op:'show_single',threadId,instanceId,sequence,deadline:Date.now()+1500});
  const event=(extra={})=>({sessionId:threadId,project:'simulated',event:'PreToolUse',turnId,
    toolName:'mcp__simulated__read',toolUseId:'call_simulated',at:now.toISOString(),subagent:false,...extra});
  return {manager,windows,request,bridge,show,event,threadId,
    hook:extra=>request({op:'hook',event:event(extra)}),restart(){instanceId=randomUUID();sequence=0;startedAt=now.toISOString();},
    advance(ms){now=new Date(now.getTime()+ms);}};
}

test('SIMULATED refusal: invalid payloads, other chat, subagent, missing ID and no bridge',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await f.hook(),{ok:true});assert.equal(f.windows.length,0);
  await f.bridge();await f.show();
  const w=f.windows[0], count=w.writes.at(-1).history.length;
  assert.deepEqual(await f.hook({toolUseId:'bad',body:'SECRET'}),{ok:false,error:'invalid request'});
  for(const extra of [{sessionId:randomUUID()},{subagent:true},{toolUseId:null},
    {event:'PostToolUse',toolUseId:'orphan'},{toolName:null}]) await f.hook(extra);
  assert.equal(w.writes.at(-1).history.length,count);
  assert.equal(w.writes.at(-1).observer.state,'unconnected');
  assert.equal(JSON.stringify(w.writes).includes('SECRET'),false);
});

test('SIMULATED success: manager records Hook and forwards only paired monotonic metadata',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();const w=f.windows[0];
  await f.hook();
  assert.equal(f.manager.snapshot().sessions[0].history.length,1,'legal Hook reached manager');
  assert.equal(w.writes.at(-1).hookCurrent?.callId,'call_simulated','target owned window receives Hook');
  assert.equal(w.writes.at(-1).hookCurrent.state,'running');
  await f.hook();assert.equal(w.writes.at(-1).history.length,1);
  await f.hook({event:'PostToolUse'});
  assert.equal(w.writes.at(-1).hookCurrent.state,'returned');
  await f.hook({event:'PostToolUse'});await f.hook();
  await f.hook({event:'PostToolUse',toolUseId:'orphan_order'});
  await f.hook({toolUseId:'orphan_order'});
  f.advance(-1);await f.hook({toolUseId:'late'});f.advance(2);
  assert.equal(w.writes.at(-1).history.length,2);
  assert.equal(w.writes.at(-1).observer.state,'unconnected');
  assert.equal(w.writes.at(-1).current,null);
  for(const item of w.writes.at(-1).history) {
    assert.equal(item.source,'host-hook');
    for(const field of ['durationMs','startedAt','completedAt'])assert.equal(field in item,false);
  }
  f.advance(300001);await new Promise(r=>setTimeout(r,35));
  assert.equal(w.writes.at(-1).hook.state,'unverified');
});

test('SIMULATED refusal: ended bridge and closed window never reopen; explicit show opens normally',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();const w=f.windows[0];
  await f.bridge('ended');await f.hook();assert.equal(w.writes.at(-1).history.length,0);
  f.restart();await f.bridge();w.onUserClose();await new Promise(r=>setTimeout(r,30));
  await f.hook({toolUseId:'closed'});assert.equal(f.windows.length,1);
  assert.equal((await f.show()).shown,true);assert.equal(f.windows.length,2);
  await f.hook({toolUseId:'reopened'});
  assert.equal(f.windows[1].writes.at(-1).hookCurrent?.callId,'reopened');
});

test('recorded receipt distinguishes duplicate, late and capacity drop without changing accept semantics',()=>{
  const state=createMultiChatState(); const at=new Date().toISOString();
  const event={sessionId:randomUUID(),project:'simulated',event:'UserPromptSubmit',turnId:randomUUID(),
    toolName:null,toolUseId:null,at,subagent:false};
  assert.equal(state.acceptRecorded(event),true);
  assert.equal(state.accept(event),true);assert.equal(state.acceptRecorded(event),false);
  assert.equal(state.acceptRecorded({...event,event:'Stop',at:new Date(Date.parse(at)-1).toISOString()}),false);
  for(let i=1;i<16;i++)assert.equal(state.accept({...event,sessionId:randomUUID()}),true);
  const overflow={...event,sessionId:randomUUID()};
  assert.equal(state.accept(overflow),true);assert.equal(state.acceptRecorded(overflow),false);
  assert.equal(state.snapshot().sessions.length,16);
});

test('SIMULATED refusal: closed turns, unmatched returns, old emissions and bounded call memory',()=>{
  const threadId=randomUUID(),turnId=randomUUID();let now=new Date();
  const p=createStatusProjection({threadId,desktopMode:true,now:()=>now,hookObservation:true});
  const event={sessionId:threadId,turnId,project:'simulated',toolName:'simulated',toolUseId:'one',
    event:'PreToolUse',subagent:false,at:now.toISOString()};
  assert.equal(p.snapshot().hook.state,'unverified');
  for(const extra of [{event:'PostToolUse',toolUseId:'unmatched'},{subagent:true},{sessionId:randomUUID()},
    {payload:'SECRET'},{toolUseId:null},{toolName:'illegal name'}])
    assert.equal(p.acceptHook({...event,...extra}),false);
  assert.equal(p.acceptHook(event),true);
  assert.equal(p.acceptHook({...event,event:'PostToolUse',toolUseId:'post_before_pre'}),false);
  assert.equal(p.acceptHook({...event,toolUseId:'post_before_pre'}),false,'an orphan return fences a later start');
  for(const extra of [{event:'PostToolUse',toolName:'different'}, {turnId:randomUUID()},
    {toolUseId:'late',at:new Date(now.getTime()-1).toISOString()},{}])
    assert.equal(p.acceptHook({...event,...extra}),false);
  assert.equal(p.acceptHook({...event,event:'PostToolUse'}),true);
  assert.equal(p.acceptHook(event),false,'terminal cannot regress');
  assert.equal(p.acceptHook({...event,event:'Stop'}),false);
  assert.equal(p.acceptHook({...event,toolUseId:'after_stop'}),false);
  const next=randomUUID();now=new Date(now.getTime()+1);
  p.acceptHook({...event,event:'UserPromptSubmit',turnId:next,at:now.toISOString()});
  p.acceptHook({...event,event:'UserPromptSubmit',at:now.toISOString()});
  assert.equal(p.acceptHook({...event,toolUseId:'closed_turn',at:now.toISOString()}),false);
  for(let i=0;i<400;i++)assert.equal(p.acceptHook({...event,turnId:next,toolUseId:'bounded_'+i,at:now.toISOString()}),true);
  assert.equal(p.acceptHook({...event,turnId:next,toolUseId:'overflow',at:now.toISOString()}),false);
  assert.equal(p.snapshot().history.length,100);
});

test('SIMULATED refusal: manager capacity drop cannot be forwarded to an owned target window',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();
  for(let i=0;i<16;i++)await f.hook({sessionId:randomUUID(),event:'UserPromptSubmit'});
  await f.hook();
  assert.equal(f.manager.snapshot().sessions.length,16);
  assert.equal(f.manager.snapshot().capacity.full,true);
  assert.equal(f.windows[0].writes.at(-1).hookCurrent,null);
});

test('SIMULATED refusal: expired bridge receives no Hook forwarding or automatic reopening',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();
  f.advance(15001);await f.hook();
  assert.equal(f.manager.snapshot().sessions[0].history.length,1);
  assert.equal(f.windows[0].writes.at(-1).hookCurrent,null);
  assert.equal(f.windows.length,1);
});

test('SIMULATED refusal: opening after a known closed turn or during another turn cannot admit late tools',async t=>{
  const f=await fixture(t);
  await f.hook({event:'UserPromptSubmit'});await f.hook({event:'Stop'});
  await f.bridge();await f.show();await f.hook();
  assert.equal(f.windows[0].writes.at(-1).hookCurrent,null);
  const next=randomUUID();await f.hook({event:'UserPromptSubmit',turnId:next});
  await f.hook({toolUseId:'closed_call'});
  await f.hook({turnId:randomUUID(),toolUseId:'foreign_turn'});
  assert.equal(f.windows[0].writes.at(-1).hookCurrent,null);
  await f.hook({turnId:next,toolUseId:'current_turn'});
  assert.equal(f.windows[0].writes.at(-1).hookCurrent.callId,'current_turn');
});

test('SIMULATED isolation: another owned chat retains its separate observer, self-report and Hook state',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();
  const threadId=randomUUID(),instanceId=randomUUID(),at=f.event().at;
  await f.request({op:'bridge',report:{threadId,instanceId,sequence:1,startedAt:at,sentAt:at,
    state:'unverified',lastConfirmedAt:null,referenceState:'unverified',lastReferenceAt:null}});
  assert.equal((await f.request({op:'show_single',threadId,instanceId,sequence:1,deadline:Date.now()+1500})).shown,true);
  const other=f.windows[1]; const before=other.writes.at(-1);
  await f.hook();assert.deepEqual(other.writes.at(-1),before);
  await f.hook({sessionId:threadId,toolUseId:'other_call'});
  assert.equal(other.writes.at(-1).hookCurrent.callId,'other_call');
  assert.equal(f.windows[0].writes.at(-1).hookCurrent.callId,'call_simulated');
  assert.equal(other.writes.at(-1).observer.state,'unconnected');
  assert.equal(other.writes.at(-1).current,null);
});

for (const boundary of ['Stop','Interrupt','UserPromptSubmit','expiry']) {
  test(`SIMULATED review: ${boundary} clears current running and refreshes rendering`,async t=>{
    const f=await fixture(t);await f.bridge();await f.show();await f.hook();
    const w=f.windows[0];
    if(boundary==='expiry')f.advance(300001);
    else { f.advance(1);await f.hook({event:boundary,...(boundary==='UserPromptSubmit'?{turnId:randomUUID()}: {})}); }
    await new Promise(r=>setTimeout(r,35));
    assert.equal(w.writes.at(-1).hookCurrent,null);
    assert.equal(w.writes.at(-1).history[0].state,'running','real start history is preserved');
    assert.equal('durationMs' in w.writes.at(-1).history[0],false);
  });
}

test('SIMULATED review: 450 normal turns keep advancing and reject old turns',()=>{
  let now=new Date();const threadId=randomUUID(),old=randomUUID();
  const p=createStatusProjection({threadId,desktopMode:true,now:()=>now,hookObservation:true});
  const e={sessionId:threadId,project:'simulated',event:'UserPromptSubmit',turnId:old,
    toolName:'simulated',toolUseId:'one',at:now.toISOString(),subagent:false};
  p.acceptHook(e);
  for(let i=0;i<450;i++) {
    now=new Date(now.getTime()+1);const turnId=randomUUID(),at=now.toISOString();
    p.acceptHook({...e,turnId,at});
    assert.equal(p.acceptHook({...e,turnId,at,event:'PreToolUse'}),true,`turn ${i}`);
    assert.equal(p.acceptHook({...e,turnId,at,event:'PostToolUse'}),true);
    p.acceptHook({...e,turnId,at,event:'Stop'});
  }
  assert.equal(p.acceptHook({...e,event:'PreToolUse'}),false);
  assert.equal(p.snapshot().history.length,100);
});

test('SIMULATED review: call capacity is visible and recovers on next turn',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();
  for(let i=0;i<401;i++)await f.hook({toolUseId:'capacity_'+i});
  const w=f.windows[0];assert.equal(w.writes.at(-1).hook.capacityLimited,true);
  assert.equal(w.writes.at(-1).history.length,100);
  f.advance(1);const turnId=randomUUID();await f.hook({event:'UserPromptSubmit',turnId});
  assert.equal(f.manager.snapshot().sessions[0].turnId,turnId,'manager acknowledges B');
  await f.hook({turnId,toolUseId:'recovered'});
  assert.equal(w.writes.at(-1).hook.capacityLimited,false);
  assert.equal(w.writes.at(-1).hookCurrent.callId,'recovered');
});

for(const gap of ['closed','expired','closed-long','expired-long'])test(`SIMULATED review: ${gap} gap synchronizes current turn without replay`,async t=>{
  const f=await fixture(t);await f.bridge();await f.show();await f.hook();
  const closed=gap.startsWith('closed');
  if(closed){f.windows[0].onUserClose();await new Promise(r=>setTimeout(r,30));}
  else f.advance(15001);
  f.advance(1);const turnId=randomUUID();await f.hook({event:'UserPromptSubmit',turnId});
  await f.hook({turnId,toolUseId:'missed'});
  if(gap.endsWith('long'))f.advance(300001);
  assert.equal(f.manager.snapshot().sessions[0].turnId,turnId,'manager acknowledges B');
  assert.deepEqual(await f.bridge(),{ok:true});
  if(closed)assert.equal((await f.show()).shown,true);
  const w=f.windows.at(-1);await f.hook({turnId,toolUseId:'fresh'});
  assert.equal(w.writes.at(-1).hookCurrent?.callId,'fresh');
  assert.equal(w.writes.at(-1).history.some(e=>e.callId==='missed'),false);
  await f.hook({turnId,toolUseId:'missed'});
  assert.equal(w.writes.at(-1).history.some(e=>e.callId==='missed'),false,'retransmitted gap event is not replayed');
  await f.hook({toolUseId:'old'});
  assert.equal(w.writes.at(-1).hookCurrent?.callId,'fresh');
  assert.equal(f.windows.length,closed?2:1);
});

test('SIMULATED review: same-turn concurrent emission order differs from arrival order; v1 unchanged',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();
  await f.hook({event:'UserPromptSubmit'});f.advance(1);const earlier=f.event().at;
  f.advance(1);await f.hook({toolUseId:'B'});
  const baseline=f.manager.snapshot();
  await f.hook({toolUseId:'A',at:earlier});
  assert.deepEqual(f.manager.snapshot(),baseline,'v1 still rejects globally older events');
  const w=f.windows[0];assert.equal(w.writes.at(-1).history.some(e=>e.callId==='A'&&e.state==='running'),true);
  f.advance(1);await f.hook({event:'PostToolUse',toolUseId:'A'});
  assert.equal(w.writes.at(-1).hookCurrent.callId,'A');
  assert.equal(w.writes.at(-1).hookCurrent.state,'returned');
  await f.hook({toolUseId:'A',at:earlier});
  assert.equal(w.writes.at(-1).hookCurrent.state,'returned');
  const count=w.writes.at(-1).history.length;
  await f.hook({event:'PostToolUse',toolUseId:'orphan_concurrent'});
  for(const extra of [
    {toolUseId:'orphan_concurrent'},
    {toolUseId:'before_turn',at:new Date(Date.parse(earlier)-2).toISOString()},
    {toolUseId:'stale',at:new Date(Date.parse(earlier)-300001).toISOString()},
    {toolUseId:'foreign',turnId:randomUUID()}, {toolUseId:'subagent',subagent:true}
  ])await f.hook(extra);
  assert.equal(w.writes.at(-1).history.length,count,'refused events cannot contaminate paired concurrent history');
});

for(const boundary of ['Stop','Interrupt']) for(const gap of ['none','closed','expired'])
test(`SIMULATED unanchored recovery: ${boundary}, ${gap}`,async t=>{
  const f=await fixture(t);await f.bridge();await f.show();await f.hook();
  await f.hook({event:'PostToolUse'});
  const closed=gap==='closed';
  if(closed){f.windows[0].onUserClose();await new Promise(r=>setTimeout(r,30));}
  if(gap==='expired')f.advance(15001);
  f.advance(1);await f.hook({event:boundary});
  const turnId=randomUUID();f.advance(1);
  if(gap!=='none') {
    await f.hook({turnId,toolUseId:'missed'});
    await f.bridge();assert.equal(f.windows.length,1,'recovery does not reopen');
    if(closed)await f.show();
    await f.hook({turnId,toolUseId:'missed'});
  }
  const w=f.windows.at(-1);
  await f.hook({event:'PostToolUse',turnId,toolUseId:'return_first_B'});
  await f.hook({turnId,toolUseId:'return_first_B'});
  await f.hook({turnId,toolUseId:'fresh'});
  assert.equal(w.writes.at(-1).hookCurrent?.callId,'fresh');
  assert.equal(w.writes.at(-1).hookCurrent.state,'running');
  f.advance(1);await f.hook({event:'PostToolUse',turnId,toolUseId:'fresh'});
  assert.equal(w.writes.at(-1).hookCurrent.state,'returned');
  for(const extra of [{toolUseId:'late_A'},{event:'PostToolUse',toolUseId:'late_return_A'},
    {event:'PostToolUse',turnId,toolUseId:'orphan_B'},{turnId,toolUseId:'orphan_B'}]) await f.hook(extra);
  assert.equal(w.writes.at(-1).hookCurrent.callId,'fresh');
  assert.equal(w.writes.at(-1).history.some(e=>e.callId==='missed'),false);
  assert.equal(w.writes.at(-1).history.some(e=>e.callId==='return_first_B'),false);
  assert.equal(f.manager.snapshot().sessions[0].turnId,null,'public v1 remains unanchored');
});

for(const anchor of [false,true])test(`SIMULATED heartbeat synchronizes ended turn, anchored=${anchor}`,async t=>{
  const f=await fixture(t);await f.bridge();await f.show();
  if(anchor)await f.hook({event:'UserPromptSubmit'});
  await f.hook();const w=f.windows[0];assert.equal(w.writes.at(-1).hookCurrent.state,'running');
  f.advance(15001);await f.hook({event:'Stop'});
  assert.equal(w.writes.at(-1).hookCurrent.state,'running');
  await f.bridge();
  assert.equal(w.writes.at(-1).hookCurrent,null,'heartbeat alone synchronizes known boundary');
  assert.equal(w.writes.at(-1).history.length,1,'no invented return or replay');
  assert.equal(f.windows.length,1);
});

test('SIMULATED refusal: no matching end, foreign/subagent end and equal boundary time cannot guess turn',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();await f.hook();
  const w=f.windows[0],turnId=randomUUID();f.advance(1);
  for(const end of [null,{event:'Stop',sessionId:randomUUID()},{event:'Interrupt',subagent:true},
    {event:'Stop',turnId:randomUUID()}]) {
    if(end)await f.hook(end);
    await f.hook({turnId,toolUseId:randomUUID()});
    assert.equal(w.writes.at(-1).hookCurrent.callId,'call_simulated');
  }
  await f.hook({event:'Stop'});const at=f.event().at;
  await f.hook({turnId,toolUseId:'equal_boundary',at});
  assert.equal(w.writes.at(-1).hookCurrent,null);
  f.advance(1);await f.hook({turnId,toolUseId:'after_boundary'});
  assert.equal(w.writes.at(-1).hookCurrent?.callId,'after_boundary');
});

test('SIMULATED refusal: ended/invalid/other bridge cannot synchronize; valid recovery never reopens',async t=>{
  const f=await fixture(t);await f.bridge();await f.show();await f.hook({event:'UserPromptSubmit'});await f.hook();
  const w=f.windows[0];f.advance(15001);await f.hook({event:'Stop'});
  assert.deepEqual(await f.request({op:'bridge',report:{}}),{ok:false,error:'invalid request'});
  const at=f.event().at;
  assert.deepEqual(await f.request({op:'bridge',report:{threadId:randomUUID(),instanceId:randomUUID(),
    sequence:1,startedAt:at,sentAt:at,state:'unverified',lastConfirmedAt:null,
    referenceState:'unverified',lastReferenceAt:null}}),{ok:true});
  assert.equal(w.writes.at(-1).hookCurrent.state,'running');
  await f.bridge('ended');assert.equal(w.writes.at(-1).hookCurrent.state,'running');
  assert.deepEqual(await f.bridge(),{ok:false,error:'invalid request'});
  w.onUserClose();await new Promise(r=>setTimeout(r,30));
  f.restart();await f.bridge();assert.equal(f.windows.length,1);
  await f.show();assert.equal(f.windows.length,2);
  assert.equal(f.windows[1].writes.at(-1).hookCurrent,null);
  assert.equal(f.windows[1].writes.at(-1).history.length,1,'retained original start is not replayed');
  assert.equal(f.windows[1].writes.at(-1).history[0].callId,'call_simulated');
});

test('SIMULATED unanchored bounded recovery: 450 rounds, old/equal emissions and v1 isolation',()=>{
  let now=new Date();const state=createMultiChatState({clock:()=>now});
  const sessionId=randomUUID(),first=randomUUID();let turnId=first;
  const base={sessionId,project:'simulated',toolName:'simulated',toolUseId:'one',subagent:false};
  const emit=(event,extra={})=>{
    const e={...base,turnId,at:now.toISOString(),event,...extra};
    state.acceptRecorded(e);return state.acceptHookToolReceipt(e);
  };
  for(let i=0;i<450;i++){
    assert.equal(emit('PreToolUse'),true);
    assert.equal(emit('PostToolUse'),true);
    now=new Date(now.getTime()+1);emit(i%2?'Stop':'Interrupt');
    assert.equal(state.hookContext(sessionId).closed,true);
    const endedAt=now.toISOString();turnId=randomUUID();
    assert.equal(emit('PreToolUse'),false,'equal boundary timestamp is ambiguous');
    now=new Date(now.getTime()+2);
    assert.equal(emit('PreToolUse'),true);
    assert.equal(emit('PreToolUse',{toolUseId:'equal_late',at:endedAt}),false);
    assert.equal(emit('PreToolUse',{turnId:first,toolUseId:'old'}),false,'retired ID or source watermark fences A');
    const snapshot=state.snapshot();assert.equal(snapshot.sessions[0].turnId,null);
    assert.equal(Object.keys(snapshot.sessions[0]).some(k=>k.startsWith('display')),false);
    now=new Date(now.getTime()+1);emit('Stop');turnId=randomUUID();now=new Date(now.getTime()+1);
  }
  assert.equal(state.snapshot().sessions[0].history.length,20);
});
