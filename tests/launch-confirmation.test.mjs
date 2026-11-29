import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, writeFile, mkdir, unlink, rmdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { createManager, requestManager, confirmDisplay } from '../src/multi-chat-manager.mjs';
import { launchManager } from '../src/launch-multi-chat-manager.mjs';

const endpoint = () => process.platform === 'win32' ? `\\\\.\\pipe\\atc-launch-test-${randomUUID()}` : path.resolve('.cache',`launch-${randomUUID()}.sock`);
const sleep = ms => new Promise(r=>setTimeout(r,ms));
async function until(check) { for(let i=0;i<200;i++) {if(check())return;await sleep(5);}assert.fail('fixture deadline'); }

test('production entry retains original twenty second lifecycle budget', async()=>{
  const source=await readFile(new URL('../src/multi-chat-manager.mjs',import.meta.url),'utf8');
  assert.ok(!source.includes('createManager({lifecycleTimeoutMs:8000})'));
});

test('controlled clock supervisor permits ten second Shown within original budget',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const child=new EventEmitter();child.connected=true;child.disconnect=()=>{child.connected=false;};child.unref=()=>{};
  const result=launchManager({forkWorker:()=>child});
  t.mock.timers.tick(10000);
  child.emit('message',{display:'shown'});
  assert.equal(await result,0);
});

test('controlled clock supervisor expires after bounded cleanup margin',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const child=new EventEmitter();child.connected=true;child.disconnect=()=>{child.connected=false;};child.unref=()=>{};
  const result=launchManager({forkWorker:()=>child});
  t.mock.timers.tick(28000);child.emit('message',{display:'shown'});
  assert.equal(await result,2);assert.equal(child.connected,false);
});

test('VBS keeps UTF-16LE BOM and fixed redacted notification branches',async()=>{
  const bytes=await readFile('启动多聊天管理器.vbs');
  assert.deepEqual([...bytes.subarray(0,2)],[255,254]);assert.equal(bytes.length%2,0);
  const source=bytes.toString('utf16le');assert.deepEqual(Buffer.from(source,'utf16le'),bytes);
  for(const text of ['shell.Run(command, 0, True)','无法启动多聊天管理器，请检查运行环境。','已请求打开多聊天管理器，但未能确认窗口显示。'])assert.ok(source.includes(text));
});

test('owned real IPC default confirmation accepts controlled Shown after eight seconds',async()=>{
  const address=endpoint();let options,release,count=0;
  const manager=createManager({endpoint:address,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){return {cleanupFailed:false};}};
  }});
  let delayed;
  try {
    await manager.start();options.onClose();
    const began=Date.now();const result=confirmDisplay({endpoint:address});
    await until(()=>release);delayed=setTimeout(()=>release(true),8250);
    assert.equal(await result,'shown');assert.ok(Date.now()-began>8000);assert.equal(count,2);
  }finally{clearTimeout(delayed);release?.(false);await manager.close();}
});

test('CScript fixture cleanup uses only explicitly owned files and empty directory',async()=>{
  const source=await readFile(new URL('./launch-confirmation.test.mjs',import.meta.url),'utf8');
  assert.ok(!/finally\s*\{await rm\(folder,/.test(source));
});

for (const mode of ['false','missing','hung','throw','cleanup-failed','true']) {
  test(`simulated renderer primary and secondary: ${mode}`, async () => {
    const address=endpoint(); let count=0;
    const manager=createManager({endpoint:address,lifecycleTimeoutMs:60,rendererFactory:async()=>{
      count++; if(mode==='throw')throw Error('PRIVATE_INJECTION');
      return { ...(mode==='missing'?{}:{shown: mode==='hung'?new Promise(()=>{}):Promise.resolve(mode==='true')}),
        write(){}, async close(){return {cleanupFailed:mode==='cleanup-failed'};} };
    }});
    const secondary=createManager({endpoint:address,lifecycleTimeoutMs:100,rendererFactory:()=>assert.fail('secondary renderer')});
    try {
      assert.deepEqual(await manager.start({confirm:true}),{primary:true,display:mode==='true'?'shown':'unconfirmed'});
      const result=await secondary.start({confirm:true});
      assert.deepEqual(result,{primary:false,display:mode==='true'?'shown':'unconfirmed'});
      assert.deepEqual(await requestManager({op:'display',extra:'PRIVATE_INJECTION'},{endpoint:address}),{ok:false,error:'invalid request'});
      assert.deepEqual(await requestManager({op:'display_confirmed',extra:true},{endpoint:address}),{ok:false,error:'invalid request'});
      assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
      if(mode==='cleanup-failed')assert.equal(count,1,'cleanup fence');
    } finally {await secondary.close();await manager.close();}
  });
}

for(const mode of ['unsupported','timeout','disconnect','invalid','extra'])test(`owned legacy IPC ${mode}`,async()=>{
  const address=endpoint();const calls=[];const sockets=new Set();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});
    socket.once('data',data=>{const message=JSON.parse(data);calls.push(message.op);
      if(message.op==='display')return socket.end('{"ok":true}\n');
      if(mode==='timeout')return;
      if(mode==='disconnect')return socket.destroy();
      socket.end(JSON.stringify(mode==='unsupported'?{ok:false,error:'invalid request'}:
        mode==='extra'?{ok:false,error:'invalid request',private:'PRIVATE_INJECTION'}:{ok:true,display:'PRIVATE_INJECTION'})+'\n');
    });
  });
  try {
    await new Promise((r,j)=>{server.once('error',j);server.listen(address,r);});
    assert.equal(await confirmDisplay({endpoint:address,timeoutMs:100}),'unconfirmed');
    assert.deepEqual(calls,mode==='unsupported'?['display_confirmed','display']:['display_confirmed']);
  }finally{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
});

test('simulated concurrent confirmation shares recovery; disconnected caller cannot close survivor',async()=>{
  const address=endpoint();let options,count=0,release;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:300,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){return {cleanupFailed:false};}};
  }});
  try {
    await manager.start();options.onClose();
    const controller=new AbortController();
    const first=requestManager({op:'display_confirmed'},{endpoint:address,signal:controller.signal}).catch(()=>null);
    await until(()=>count===2);
    const second=requestManager({op:'display_confirmed'},{endpoint:address});
    await sleep(20);controller.abort();await first;release(true);
    assert.deepEqual(await second,{ok:true,display:'shown'});assert.equal(count,2);
  }finally{release?.(false);await manager.close();}
});

test('simulated sole cancelled recovery fences late Shown and closes its owned renderer',async()=>{
  const address=endpoint();let options,count=0,release,closes=0;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:100,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){closes++;return {cleanupFailed:false};}};
  }});
  try {
    await manager.start();options.onClose();
    const controller=new AbortController();
    const request=requestManager({op:'display_confirmed'},{endpoint:address,signal:controller.signal}).catch(()=>null);
    await until(()=>count===2);controller.abort();await request;await until(()=>closes===2);
    release(true);await sleep(20);assert.equal(manager.getDisplayStatus().available,false);
  }finally{release?.(false);await manager.close();}
});

test('simulated genuine user-close during confirmation is neutral and does not rebuild',async()=>{
  const address=endpoint();let options,count=0,release;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:100,rendererFactory:async o=>{
    options=o;count++;return {shown:new Promise(r=>release=r),write(){},async close(){return {cleanupFailed:false};}};
  }});
  try {
    const starting=manager.start({confirm:true});await until(()=>options);
    const request=requestManager({op:'display_confirmed'},{endpoint:address});await sleep(20);
    options.onUserClose();release(false);
    assert.equal((await starting).display,'user_closed');
    assert.deepEqual(await request,{ok:true,display:'user_closed'});assert.equal(count,1);
  }finally{release?.(false);await manager.close();}
});

test('simulated hanging creation fences reconstruction and reaps late factory result',async()=>{
  const address=endpoint();let release,count=0,closes=0;
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:40,rendererFactory:()=>{
    count++;return new Promise(r=>release=r);
  }});
  try {
    assert.equal((await manager.start({confirm:true})).display,'unconfirmed');
    assert.deepEqual(await requestManager({op:'display_confirmed'},{endpoint:address}),{ok:true,display:'unconfirmed'});
    assert.equal(count,1);
    release({shown:Promise.resolve(true),write(){assert.fail('late write');},async close(){closes++;return {cleanupFailed:false};}});
    await until(()=>closes===1);assert.equal(manager.getDisplayStatus().available,false);
    assert.equal(manager.getDisplayStatus().cleanupFailed,true);
  }finally{release?.({write(){},async close(){return {cleanupFailed:false};}});await manager.close();}
});

test('confirmation rejects invalid local timeout and injected response extras',async()=>{
  for(const timeoutMs of [0,-1,27501,NaN,'10'])await assert.rejects(confirmDisplay({timeoutMs}));
  let count=0;
  assert.equal(await confirmDisplay({request:async()=>{count++;return {ok:true,display:'shown',private:'PRIVATE_INJECTION'};}}),'unconfirmed');
  assert.equal(count,1);
  assert.equal(await launchManager({forkWorker:()=>{throw Error('PRIVATE_INJECTION');}}),2);
});

test('simulated confirmation pressure retains short-request slots and rejects extra waiter',async()=>{
  const address=endpoint();let options,count=0,release;const requests=[];
  const manager=createManager({endpoint:address,lifecycleTimeoutMs:500,rendererFactory:async o=>{
    options=o;count++;return {shown:count===1?Promise.resolve(true):new Promise(r=>release=r),write(){},async close(){return {cleanupFailed:false};}};
  }});
  try {
    await manager.start();options.onClose();
    for(let i=0;i<12;i++) {
      requests.push(requestManager({op:'display_confirmed'},{endpoint:address,timeoutMs:1000}));
      await sleep(5);
    }
    assert.deepEqual(await requestManager({op:'ping'},{endpoint:address}),{ok:true});
    assert.deepEqual(await requestManager({op:'display_confirmed'},{endpoint:address}),{ok:true,display:'unconfirmed'});
    release(true);
    for(const result of await Promise.all(requests))assert.deepEqual(result,{ok:true,display:'shown'});
    assert.equal(count,2);
  }finally{release?.(false);await Promise.allSettled(requests);await manager.close();}
});

for(const mode of ['shown','user_closed','unconfirmed','invalid','exit','error','timeout'])test(`launch supervisor controlled worker ${mode}`,async()=>{
  let disconnected=0,unref=0;
  const child=new EventEmitter();child.connected=true;child.disconnect=()=>{disconnected++;child.connected=false;};child.unref=()=>unref++;
  const result=launchManager({timeoutMs:30,forkWorker:(file,args,options)=>{
    assert.ok(file.endsWith('multi-chat-manager.mjs'));assert.equal(options.windowsHide,true);
    queueMicrotask(()=>{if(mode==='exit'||mode==='error')child.emit(mode);else if(mode!=='timeout')child.emit('message',{display:mode});});return child;
  }});
  assert.equal(await result,['shown','user_closed'].includes(mode)?0:2);assert.equal(disconnected,1);assert.equal(unref,1);
});

test('actual VBS source reaches fixed notification via controlled shell and notification stubs', {skip:process.platform!=='win32'},async t=>{
  const folder=path.resolve('.cache',`launch-vbs-${randomUUID()}`);await mkdir(folder);
  const createdFiles=[];
  try {
    const source=(await readFile('启动多聊天管理器.vbs')).toString('utf16le').replace(/^\uFEFF/,'');
    for(const mode of [0,2,3]) {
      const stub=`Class ControlledShell\r\n Public CurrentDirectory\r\n Public Function Run(command, style, wait)\r\n If InStr(command, "src\\launch-multi-chat-manager.mjs") = 0 Or style <> 0 Or wait <> True Then Err.Raise 5\r\n ${mode===3?'Err.Raise 5':`Run = ${mode}`}\r\n End Function\r\nEnd Class\r\nSub Notify(message, style, title)\r\n WScript.StdOut.WriteLine message\r\nEnd Sub\r\n`;
      const controlled='Option Explicit\r\n'+stub+source.replace('Option Explicit','').replace('Set shell = CreateObject("WScript.Shell")','Set shell = New ControlledShell').replaceAll('MsgBox ','Notify ');
      const file=path.join(folder,`controlled-${mode}.vbs`);await writeFile(file,Buffer.from('\uFEFF'+controlled,'utf16le'),{flag:'wx'});createdFiles.push(file);
      let unicode;
      try { unicode=await promisify(execFile)('cscript.exe',['//Nologo','//U',file],{encoding:'buffer',windowsHide:true}); }
      catch(error) {
        const output=error.stdout?.toString('utf16le')+' '+error.stdout?.toString();
        if(output.includes('Loading your settings failed.') && output.includes('Access is denied.')) {
          t.diagnostic(`controlled CScript invocation failed: exit ${error.code}; Loading your settings failed. Access is denied.`);
          t.skip('this controlled invocation failed before the VBS stub; host validation remains required');return;
        }
        throw error;
      }
      const output=unicode.stdout.toString('utf16le').trim();
      assert.equal(output,mode===0?'':mode===2?'已请求打开多聊天管理器，但未能确认窗口显示。':'无法启动多聊天管理器，请检查运行环境。');
      assert.ok(!output.includes('PRIVATE_INJECTION'));
    }
  }finally{
    for(const file of createdFiles)await unlink(file);
    await rmdir(folder);
  }
});
