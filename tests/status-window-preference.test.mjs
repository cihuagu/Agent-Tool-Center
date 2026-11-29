import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import * as windows from '../src/status-window.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const cache = path.join(project, '.cache');
// SIMULATED identifiers only; no real host binding.
const threadId = '12345678-1234-1234-1234-000000000001';
const other = '12345678-1234-1234-1234-000000000002';
const delay = () => new Promise(resolve => setTimeout(resolve, 10));
async function promptly(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('window operation did not settle promptly')), 250);
  })]); } finally { clearTimeout(timer); }
}
async function fixture(t) {
  await fs.mkdir(cache, { recursive: true });
  const directory = await fs.mkdtemp(path.join(cache, 'window-preference-test-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(directory)), await fs.realpath(cache));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}
async function preference(t, directory, id = threadId) {
  // Missing implementation is an explicit functional assertion, never import RED.
  const module = await import('../src/status-window-preference.mjs').catch(() => ({}));
  assert.equal(typeof module.createWindowPreference, 'function', 'persistent window intention API exists');
  return module.createWindowPreference({ threadId: id, directory: directory ?? await fixture(t) });
}
function host(directory, extra = {}) {
  assert.equal(typeof windows.createStatusWindowSession, 'function', 'window session supports fresh explicit show');
  const renderers = [];
  const diagnostics = [];
  const session = windows.createStatusWindowSession({
    threadId, preferenceDirectory: directory, desktopMode: true, statusRefreshIntervalMs: 0,
    createObserver: () => ({ async start() {}, async stop() {}, getStatus: () => ({}) }),
    rendererFactory: async callbacks => {
      const renderer = { ...callbacks, shown: Promise.resolve(true), writes: [], closed: 0,
        write(value) { this.writes.push(value); }, async close() { this.closed++; } };
      renderers.push(renderer);
      return renderer;
    },
    onDiagnostic: value => diagnostics.push(value), ...extra
  });
  return { session, renderers, diagnostics };
}

test('preference refuses malformed, oversized and unknown-busy storage without changing bytes', async t => {
  const directory = await fixture(t);
  const store = await preference(t, directory);
  const record = path.join(directory, `${threadId}.json`);
  for (const data of ['{', ' '.repeat(1025), '{"version":1,"hidden":false,"generation":0,"extra":1}',
    '{"version":1,"hidden":"true","generation":0}', '{"version":1,"hidden":false,"generation":-1}',
    '{"version":2,"hidden":false,"generation":1}', '[]', 'null', '{"version":1,"hidden":false}',
    '{"version":1,"hidden":false,"generation":1.5}']) {
    await fs.writeFile(record, data);
    await assert.rejects(store.claim(false), /STATUS_WINDOW_PREFERENCE_FAILED/);
    assert.equal(await fs.readFile(record, 'utf8'), data);
  }
  await fs.writeFile(record, '{"version":1,"hidden":false,"generation":0}');
  const lock = path.join(directory, `${threadId}.lock`);
  await fs.writeFile(lock, 'unknown owner');
  await assert.rejects(store.claim(true), /STATUS_WINDOW_PREFERENCE_FAILED/);
  assert.equal(await fs.readFile(lock, 'utf8'), 'unknown owner');
});

test('preference refuses record directories and exhaustion without changing stored data', async t => {
  const directory = await fixture(t), store = await preference(t, directory);
  const record = path.join(directory, `${threadId}.json`);
  await fs.mkdir(record);
  await assert.rejects(store.claim(true), /STATUS_WINDOW_PREFERENCE_FAILED/);
  await fs.rmdir(record);
  const bytes = JSON.stringify({ version: 1, hidden: false, generation: Number.MAX_SAFE_INTEGER });
  await fs.writeFile(record, bytes);
  await assert.rejects(store.claim(true), /STATUS_WINDOW_PREFERENCE_FAILED/);
  assert.equal(await fs.readFile(record, 'utf8'), bytes);
});

test('preference refuses hardlinked records', async t => {
  const directory = await fixture(t), store = await preference(t, directory);
  await store.claim(false);
  const record = path.join(directory, `${threadId}.json`);
  await fs.link(record, path.join(directory, 'linked'));
  await assert.rejects(store.claim(false), /STATUS_WINDOW_PREFERENCE_FAILED/);
});

test('preference refuses symbolic file links without touching their target', async t => {
  const directory = await fixture(t), store = await preference(t, directory);
  const target = path.join(directory, 'target.json');
  const bytes = '{"version":1,"hidden":false,"generation":0}';
  await fs.writeFile(target, bytes);
  try {
    await fs.symlink(target, path.join(directory, `${threadId}.json`), 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`file symlink creation unavailable: ${error.code}`);
    return;
  }
  await assert.rejects(store.claim(true), /STATUS_WINDOW_PREFERENCE_FAILED/);
  assert.equal(await fs.readFile(target, 'utf8'), bytes);
});

test('UUID trailing newline refuses before filesystem use', async t => {
  const directory = await fixture(t);
  await preference(t, directory);
  const { createWindowPreference } = await import('../src/status-window-preference.mjs');
  assert.throws(() => createWindowPreference({ threadId: threadId + '\n', directory }), /STATUS_WINDOW_PREFERENCE_FAILED/);
});

test('owned user-close marker drained during normal parent cleanup still persists; generic cleanup does not', async t => {
  const directory = await fixture(t), f = host(directory);
  await f.session.start();
  // SIMULATED pipe drain: marker was emitted by FormClosed before pipe shutdown,
  // and arrives while Node is awaiting the owned child cleanup.
  f.renderers[0].close = async () => { await delay(); f.renderers[0].onUserClose(); };
  await f.session.close();
  const next = host(directory); await next.session.start();
  assert.equal(next.renderers.length, 0, 'normal bridge shutdown must await a valid drained close marker');
  await next.session.close();
});

test('start during explicit show cannot await itself', { timeout: 2000 }, async t => {
  const directory = await fixture(t), f = host(directory);
  const show = f.session.showStatusWindow();
  const start = f.session.start();
  assert.deepEqual(await Promise.all([show, start]), [{ shown: true }, { shown: true }]);
  await f.session.close();
});

test('review: show reuses successful starting and visible controller without restarting local state', async t => {
  const directory = await fixture(t);
  let acknowledge, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const shown = new Promise(resolve => { acknowledge = resolve; });
  let observers = 0;
  const f = host(directory, {
    rendererFactory: async callbacks => {
      const renderer = { ...callbacks, shown, expanded: true, scroll: 37, closed: 0,
        write() {}, async close() { this.closed++; } };
      f.renderers.push(renderer); entered(); return renderer;
    },
    createObserver: () => { observers++; return { async start() {}, async stop() {}, getStatus: () => ({}) }; }
  });
  t.after(() => f.session.close());
  const initial = f.session.start(); await ready;
  const show = f.session.showStatusWindow(); acknowledge(true);
  assert.deepEqual(await initial, { shown: true });
  assert.deepEqual(await show, { shown: true });
  assert.deepEqual(await f.session.showStatusWindow(), { shown: true });
  assert.equal(f.renderers.length, 1, 'successful initial window must be reused');
  assert.equal(f.renderers[0].closed, 0);
  assert.equal(observers, 1);
  assert.deepEqual([f.renderers[0].expanded, f.renderers[0].scroll], [true, 37]);
});

test('review: unconfirmed owned renderer cleanup blocks explicit replacement', async t => {
  for (const rejects of [false, true]) {
    const f = host(await fixture(t)); t.after(() => f.session.close());
    await f.session.start();
    f.renderers[0].close = async () => {
      if (rejects) throw Error('SIMULATED_CLEANUP_FAILURE');
      return { cleanupFailed: true };
    };
    f.renderers[0].onClose();
    assert.deepEqual(await f.session.showStatusWindow(), { shown: false });
    assert.equal(f.renderers.length, 1, 'unconfirmed cleanup cannot create a second renderer');
    assert.equal((await f.session.close()).cleanupFailed, true);
  }
});

test('timing: false Shown cleanup failure fences replacement while success permits explicit reopen', async t => {
  for (const failure of ['none', 'result', 'rejection']) {
    let stops = 0;
    const f = host(await fixture(t), {
      createObserver: () => ({ async start() {}, async stop() { stops++; }, getStatus: () => ({}) }),
      rendererFactory: async callbacks => {
        const first = f.renderers.length === 0;
        const renderer = { ...callbacks, shown: Promise.resolve(!first), write() {}, closed: 0,
          async close() {
            this.closed++;
            if (first && failure === 'rejection') throw Error('SIMULATED_CLOSE_FAILURE');
            return { cleanupFailed: first && failure === 'result' };
          } };
        f.renderers.push(renderer); return renderer;
      }
    });
    try {
      assert.deepEqual(await promptly(f.session.start()), { shown: false });
      assert.equal(f.renderers[0].closed, 1, 'automatic false Shown cleans up before returning');
      assert.equal(stops, 1);
      assert.deepEqual(await promptly(f.session.showStatusWindow()), { shown: failure === 'none' });
      assert.equal(f.renderers.length, failure === 'none' ? 2 : 1);
      assert.deepEqual(await promptly(f.session.close()), { cleanupFailed: failure !== 'none' });
    } finally { await f.session.close(); }
  }
});

test('timing: spawned native child is terminated before EOF grace or controlled late Shown', {
  skip: process.platform !== 'win32' ? 'requires fixed Windows compiler path' : false
}, async t => {
  const directory = await fixture(t);
  const moduleUrl = new URL('../src/status-window.mjs', import.meta.url).href;
  const wrapper = `import {EventEmitter} from 'node:events';
    export function execFile(command,args,options,callback) { globalThis.compiled=true; callback(null); }
    export function spawn() {
      assertCompiled(); globalThis.spawned=true;
      const child=new EventEmitter(); let alive=true;
      const opportunity=()=>{ if(alive) { globalThis.lateDisplays++; child.stdout.emit('data',Buffer.from('ATC_WINDOW_SHOWN_V1\\n')); } };
      globalThis.releaseLateShow=opportunity;
      const finish=()=>{ if(!alive)return; alive=false; globalThis.retained=false; child.emit('close',0); };
      globalThis.retained=true;
      child.stdin=new EventEmitter(); child.stdout=new EventEmitter(); child.stderr=new EventEmitter();
      child.stdin.write=()=>true;
      child.stdin.end=()=>{ globalThis.actions.push('eof'); globalThis.childAction('eof'); opportunity(); finish(); };
      for(const stream of [child.stdin,child.stdout,child.stderr]) stream.destroy=()=>{};
      child.kill=()=>{ globalThis.actions.push('kill'); globalThis.childAction('kill'); finish(); opportunity(); return true; };
      return child;
    }
    function assertCompiled(){ if(!globalThis.compiled) throw Error('compiler was not successful'); }`;
  const loader = `export function resolve(specifier,context,next) {
    if(specifier==='node:child_process' && context.parentURL===${JSON.stringify(moduleUrl)})
      return {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(wrapper))},shortCircuit:true};
    return next(specifier,context);
  }`;
  const preload = path.join(directory, 'spawned-preload.mjs');
  await fs.writeFile(preload, `import {register} from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(loader))},import.meta.url);`);
  const source = `import assert from 'node:assert/strict';
    import {createStatusWindowSession,createNativeRenderer} from ${JSON.stringify(moduleUrl)};
    globalThis.actions=[]; globalThis.lateDisplays=0;
    const actionBarrier=new Promise(resolve=>{globalThis.childAction=resolve;});
    const negative=process.argv[2]==='negative';
    let allowCleanup, suppressed=false, manualClose=false;
    const cleanupAllowed=new Promise(resolve=>{allowCleanup=resolve;});
    const phase=(name,extra={})=>console.log(JSON.stringify({simulation:'SIMULATED',control:negative?'negative':'positive',
      phase:name,manualClose,actions:[...actions],lateDisplays,retained:globalThis.retained,...extra}));
    let ready; const started=new Promise(resolve=>{ready=resolve;});
    const session=createStatusWindowSession({threadId:${JSON.stringify(threadId)},preferenceDirectory:process.argv[1],
      statusRefreshIntervalMs:0,createObserver:()=>({async start(){ready();},async stop(){},getStatus(){return {};}}),
      rendererFactory:async options=>{
        // The negative fixture must suppress both direct signal cleanup and
        // controller-owned close; the positive fixture keeps the actual signal.
        const renderer=await createNativeRenderer(negative
          ? {...options,signal:new AbortController().signal} : options);
        return {...renderer,async close(){
          // Keep outer abort/show:false intact, holding native cleanup until
          // the bounded child-process finally fallback releases it.
          if(negative) { suppressed=true; await cleanupAllowed; }
          return renderer.close();
        }};
      },onDiagnostic(){}});
    try {
      const abort=new AbortController(); const show=session.showStatusWindow({signal:abort.signal});
      await started; assert.equal(spawned,true); assert.deepEqual(actions,[]); assert.equal(lateDisplays,0);
      abort.abort(); assert.deepEqual(await show,{shown:false});
      phase('show:false');
      let timer, firstAction;
      try {
        firstAction=await Promise.race([actionBarrier,new Promise(resolve=>{
          timer=setTimeout(()=>resolve('no-action'),300);
        })]);
      } finally { clearTimeout(timer); }
      phase('before-manual-close-assertion',{firstAction,suppressed});
      try {
        assert.equal(firstAction,'kill','cancellation must kill unconfirmed child before manual session.close');
      } catch(error) {
        phase('pre-manual-close-assertion-failed',{code:error.code,message:error.message,actual:error.actual,expected:error.expected});
        throw error;
      }
      assert.equal(actions[0],'kill','unconfirmed spawned child must terminate before EOF grace/late display');
      releaseLateShow();
      assert.equal(lateDisplays,0,'controlled late display must never run on a live child');
      assert.equal(retained,false,'no owned child retained');
      phase('pre-manual-close-passed');
    } finally {
      phase('finally-fallback'); manualClose=true; allowCleanup();
      assert.deepEqual(await session.close(),{cleanupFailed:false});
      phase('fallback-complete');
    }`;
  for (const control of ['positive', 'negative']) {
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', source, directory, control],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    t.diagnostic(`SIMULATED ${control} control: inner exit=${child.status}\n${child.stdout}${child.stderr}`);
    assert.ifError(child.error); // Timeout/setup/import failures are never sensitivity proof.
    assert.equal(child.signal, null);
    const phases = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.ok(phases.every(value => value.simulation === 'SIMULATED' && value.control === control));
    assert.equal(phases[0].phase, 'show:false');
    assert.equal(phases[0].manualClose, false);
    const before = phases[1];
    assert.equal(before.phase, 'before-manual-close-assertion');
    assert.equal(before.manualClose, false);
    if (control === 'positive') {
      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual([before.firstAction, before.actions, before.lateDisplays, before.retained], ['kill', ['kill'], 0, false]);
      assert.equal(phases[2].phase, 'pre-manual-close-passed');
      assert.equal(phases[2].manualClose, false);
      assert.equal(phases[2].lateDisplays, 0);
      assert.equal(phases[2].retained, false);
    } else {
      assert.equal(child.status, 1, 'negative control must exit on the intended functional assertion');
      assert.deepEqual([before.firstAction, before.actions, before.retained, before.suppressed], ['no-action', [], true, true]);
      const failed = phases[2];
      assert.equal(failed.phase, 'pre-manual-close-assertion-failed');
      assert.equal(failed.manualClose, false);
      assert.equal(failed.code, 'ERR_ASSERTION');
      assert.equal(failed.actual, 'no-action');
      assert.equal(failed.expected, 'kill');
      assert.equal(failed.message.split('\n')[0], 'cancellation must kill unconfirmed child before manual session.close');
      assert.match(child.stderr, /AssertionError \[ERR_ASSERTION\]: cancellation must kill unconfirmed child before manual session.close/);
    }
    assert.equal(phases[3].phase, 'finally-fallback');
    assert.equal(phases[3].manualClose, false);
    assert.deepEqual(phases[4], { simulation: 'SIMULATED', control, phase: 'fallback-complete',
      manualClose: true, actions: ['kill'], lateDisplays: 0, retained: false });
  }
});

test('review: canceled sole show reaps late factory; old cancellation cannot close newer operation', async t => {
  let ready, entered;
  const pending = new Promise(resolve => { ready = resolve; });
  const called = new Promise(resolve => { entered = resolve; });
  let factorySignal, writes = 0, reaped = 0, factories = 0;
  const f = host(await fixture(t), { rendererFactory: async ({ signal }) => {
    factories++; factorySignal = signal; entered();
    return factories === 1 ? pending : { shown: Promise.resolve(true), write() { writes++; }, async close() {} };
  } });
  t.after(async () => { ready({ write() {}, async close() {} }); await f.session.close(); });
  const abort = new AbortController();
  const old = f.session.showStatusWindow({ signal: abort.signal }); await called;
  abort.abort();
  assert.deepEqual(await promptly(old), { shown: false });
  assert.equal(factorySignal?.aborted, true, 'request cancellation reaches pending factory');
  const newer = f.session.showStatusWindow();
  ready({ shown: Promise.resolve(true), write() { writes++; }, async close() { reaped++; } });
  assert.deepEqual(await newer, { shown: true });
  abort.abort();
  assert.equal(factories, 2);
  assert.equal(reaped, 1, 'only canceled owned renderer reaped before replacement');
  assert.equal(writes > 0, true);
});

test('review: sole show joining automatic startup cancels and reaps its late renderer without saving hidden', async t => {
  const directory = await fixture(t);
  let ready, entered, closed, factorySignal, writes = 0, closes = 0;
  const pending = new Promise(resolve => { ready = resolve; });
  const called = new Promise(resolve => { entered = resolve; });
  const reaped = new Promise(resolve => { closed = resolve; });
  const renderer = { shown: Promise.resolve(true), write() { writes++; },
    async close() { closes++; closed(); } };
  const f = host(directory, { rendererFactory: async ({ signal }) => {
    factorySignal = signal; entered(); return pending;
  } });
  t.after(async () => { ready(renderer); await f.session.close(); });
  const initial = f.session.start(); await called;
  const record = path.join(directory, `${threadId}.json`);
  const before = await fs.readFile(record, 'utf8');
  assert.equal(JSON.parse(before).hidden, false);
  const abort = new AbortController();
  const show = f.session.showStatusWindow({ signal: abort.signal });
  abort.abort();
  assert.deepEqual(await promptly(show), { shown: false });
  assert.equal(factorySignal.aborted, true, 'sole joined request cancellation reaches automatic factory');
  assert.deepEqual(await promptly(initial), { shown: false });
  ready(renderer); await promptly(reaped);
  assert.equal(closes, 1);
  assert.equal(writes, 0, 'canceled automatic startup never writes to late renderer');
  assert.equal(await fs.readFile(record, 'utf8'), before, 'cancellation leaves same-chat saved intention unchanged');
});

test('review: canceling one coalesced waiter preserves another live show', async t => {
  let ready, entered, factorySignal, closes = 0, factories = 0;
  const pending = new Promise(resolve => { ready = resolve; });
  const called = new Promise(resolve => { entered = resolve; });
  const f = host(await fixture(t), { rendererFactory: async ({ signal }) => {
    factorySignal = signal; factories++; entered(); return pending;
  } });
  t.after(() => f.session.close());
  const abort = new AbortController();
  const a = f.session.showStatusWindow({ signal: abort.signal }); await called;
  const b = f.session.showStatusWindow();
  await delay(); abort.abort();
  ready({ shown: Promise.resolve(true), write() {}, async close() { closes++; } });
  assert.deepEqual(await a, { shown: false });
  assert.deepEqual(await b, { shown: true });
  assert.equal(factorySignal.aborted, false);
  assert.equal(factories, 1); assert.equal(closes, 0);
});

test('failed hide quarantines its owned lock so repairing just the record cannot auto-open', async t => {
  const directory = await fixture(t), f = host(directory);
  await f.session.start();
  const record = path.join(directory, `${threadId}.json`);
  const bytes = await fs.readFile(record);
  await fs.writeFile(record, '{}');
  f.renderers[0].onUserClose(); await f.session.close();
  await fs.writeFile(record, bytes);
  const next = host(directory); await next.session.start();
  assert.equal(next.renderers.length, 0, 'unconfirmed user intention must fail closed across reconnect');
  await next.session.close();
});

test('SIMULATED atomic rename failure preserves old bytes and leaves an owned conservative failure fence', async t => {
  const directory = await fixture(t);
  const moduleUrl = new URL('../src/status-window-preference.mjs', import.meta.url).href;
  const flag = path.join(directory, 'simulate-rename-failure');
  const wrapper = `import * as original from 'node:fs/promises'; export * from 'node:fs/promises';
    export async function rename(a,b) {
      try { await original.access(${JSON.stringify(flag)}); }
      catch { return original.rename(a,b); }
      throw Error('SIMULATED_RENAME_FAILURE');
    }`;
  const loader = `export function resolve(specifier,context,next) {
    if (specifier === 'node:fs/promises' && context.parentURL === ${JSON.stringify(moduleUrl)})
      return {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(wrapper))},shortCircuit:true};
    return next(specifier,context);
  }`;
  const preload = path.join(directory, 'preload.mjs');
  await fs.writeFile(preload, `import {register} from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(loader))},import.meta.url);`);
  const source = `import assert from 'node:assert/strict'; import * as fs from 'node:fs/promises';
    import {createWindowPreference} from ${JSON.stringify(moduleUrl)};
    const directory=process.argv[1], threadId=${JSON.stringify(threadId)};
    const store=createWindowPreference({threadId,directory});
    const state=await store.claim(false), record=directory+'/'+threadId+'.json';
    const before=await fs.readFile(record,'utf8');
    await fs.writeFile(${JSON.stringify(flag)},'SIMULATED');
    await assert.rejects(store.hide(state.generation),/STATUS_WINDOW_PREFERENCE_FAILED/);
    await fs.unlink(${JSON.stringify(flag)});
    await assert.rejects(createWindowPreference({threadId,directory}).claim(false),/STATUS_WINDOW_PREFERENCE_FAILED/);
    assert.equal(await fs.readFile(record,'utf8'),before);
    assert.equal((await fs.stat(directory+'/'+threadId+'.lock')).size,0);
    assert.equal((await fs.readdir(directory)).some(name=>name.endsWith('.tmp')),false);
    console.log('SIMULATED_RENAME_FAILURE_FENCED');`;
  const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', source, directory],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'SIMULATED_RENAME_FAILURE_FENCED');
});

test('preference rejects nonlowercase UUID, cache escape and directory junctions', async t => {
  const directory = await fixture(t);
  const store = await preference(t, directory);
  const module = await import('../src/status-window-preference.mjs');
  assert.throws(() => module.createWindowPreference({ threadId: threadId.replace('12345678', 'ABCDEFAB'), directory }));
  assert.throws(() => module.createWindowPreference({ threadId, directory: project }));
  const target = path.join(directory, 'target');
  await fs.mkdir(target);
  const linked = path.join(directory, 'junction');
  await fs.symlink(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const bad = module.createWindowPreference({ threadId, directory: linked });
  await assert.rejects(bad.claim(false), /STATUS_WINDOW_PREFERENCE_FAILED/);
  await fs.unlink(linked);
  assert.equal((await store.claim(false)).hidden, false);
});

test('serialized generations fence old late-close, isolate threads, persist minimal exact record', async t => {
  const directory = await fixture(t);
  const a = await preference(t, directory), b = await preference(t, directory);
  const old = await a.claim(false);
  const shown = await b.claim(true);
  assert.ok(shown.generation > old.generation);
  assert.equal(await a.hide(old.generation), false);
  assert.equal(await b.hide(shown.generation), true);
  assert.equal((await a.claim(false)).hidden, true);
  assert.equal((await (await preference(t, directory, other)).claim(false)).hidden, false);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, `${threadId}.json`))),
    { version: 1, hidden: true, generation: shown.generation });
});

test('multiple owned processes serialize generations and stale hides cannot defeat explicit show', async t => {
  const directory = await fixture(t);
  const a = await preference(t, directory);
  const old = await a.claim(false);
  const moduleUrl = new URL('../src/status-window-preference.mjs', import.meta.url).href;
  const script = `import {createWindowPreference} from ${JSON.stringify(moduleUrl)}; const s=createWindowPreference({threadId:${JSON.stringify(threadId)},directory:process.argv[1]}); console.log(JSON.stringify(await s.claim(true)));`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, directory], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', data => { output += data; }); child.stderr.resume();
    const timer = setTimeout(() => { child.kill(); }, 5000);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(JSON.parse(output)) : reject(Error(`owned process exit ${code}`)); });
  });
  const values = await Promise.all([run(), run(), run()]);
  assert.equal(new Set(values.map(v => v.generation)).size, 3);
  assert.equal(await a.hide(old.generation), false);
  const saved = JSON.parse(await fs.readFile(path.join(directory, `${threadId}.json`)));
  assert.equal(saved.generation, Math.max(...values.map(v => v.generation)));
  assert.equal(saved.hidden, false);
});

test('bounded fixed parser accepts only complete owned-pipe Shown/UserClosed lines', () => {
  assert.equal(typeof windows.createWindowSignalParser, 'function', 'owned-pipe signal parser exists');
  const events = [];
  const parser = windows.createWindowSignalParser(value => events.push(value));
  parser.push(Buffer.from('ATC_WINDOW_SH'));
  parser.push(Buffer.from('OWN_V1\nPRIVATE\nATC_WINDOW_USER_CLOSED_V1\r\n'));
  parser.push(Buffer.from('x'.repeat(100000) + 'ATC_WINDOW_SHOWN_V1\n'));
  parser.push(Buffer.from('ATC_WINDOW_SHOWN_V1\n'));
  parser.push(Buffer.from('ATC_WINDOW_USER_CLOSED_V1')); // incomplete EOF is ignored
  assert.deepEqual(events, ['shown', 'user_closed', 'shown']);
});

test('review: production compiler receives abort signal and canceled compilation cannot spawn executable', {
  skip: process.platform !== 'win32' ? 'requires fixed Windows compiler path' : false
}, async t => {
  const directory = await fixture(t);
  const moduleUrl = new URL('../src/status-window.mjs', import.meta.url).href;
  const wrapper = `export function execFile(command,args,options,callback) {
    globalThis.reviewCompilerSignal=options.signal;
    globalThis.reviewAbort.abort(); callback(null);
  }
  export function spawn() { globalThis.reviewSpawns++; throw Error('SIMULATED_FORBIDDEN_SPAWN'); }`;
  const loader = `export function resolve(specifier,context,next) {
    if(specifier==='node:child_process' && context.parentURL===${JSON.stringify(moduleUrl)})
      return {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(wrapper))},shortCircuit:true};
    return next(specifier,context);
  }`;
  const preload = path.join(directory,'compiler-preload.mjs');
  await fs.writeFile(preload, `import {register} from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(loader))},import.meta.url);`);
  const source = `import assert from 'node:assert/strict';
    import {createNativeRenderer} from ${JSON.stringify(moduleUrl)};
    globalThis.reviewAbort=new AbortController(); globalThis.reviewSpawns=0;
    let rejected=false;
    try { await createNativeRenderer({signal:reviewAbort.signal,onClose(){}}); } catch { rejected=true; }
    assert.equal(rejected,true);
    assert.equal(reviewSpawns,0,'canceled compilation must not spawn executable');
    assert.equal(reviewCompilerSignal,reviewAbort.signal,'actual csc execFile options carry cancellation');
    console.log('SIMULATED_COMPILER_ABORT_NO_SPAWN');`;
  const child = spawnSync(process.execPath,['--import',pathToFileURL(preload).href,'--input-type=module','-e',source],
    {encoding:'utf8',windowsHide:true,timeout:5000});
  assert.ifError(child.error);
  assert.equal(child.status,0,child.stderr);
  assert.equal(child.stdout.trim(),'SIMULATED_COMPILER_ABORT_NO_SPAWN');
});

test('generic exit/error never saves hidden; user close persists across normal bridge close and reconnect', async t => {
  const directory = await fixture(t);
  for (const reason of ['exit', 'crash', 'pipe-error', 'eof']) {
    const f = host(directory); t.after(() => f.session.close());
    await f.session.start(); f.renderers[0].onClose(reason); await f.session.close();
    const next = host(directory); await next.session.start();
    assert.equal(next.renderers.length, 1, reason); await next.session.close();
  }
  const f = host(directory); await f.session.start();
  f.renderers[0].onUserClose(); await f.session.close();
  const next = host(directory); t.after(() => next.session.close()); await next.session.start();
  assert.equal(next.renderers.length, 0, 'same-chat reconnect stays hidden');
  const isolated = host(directory, { threadId: other });
  await isolated.session.start(); assert.equal(isolated.renderers.length, 1); await isolated.session.close();
  const mode = path.join(directory, 'mode-unchanged.json');
  await fs.writeFile(mode, '{"version":1,"mode":"UNKNOWN"}');
  const before = await fs.readFile(mode);
  assert.deepEqual(await Promise.all([next.session.showStatusWindow(), next.session.showStatusWindow()]), [{ shown: true }, { shown: true }]);
  assert.equal(next.renderers.length, 1);
  assert.deepEqual(await fs.readFile(mode), before);
});

test('close persistence failure suppresses auto-open; saved intent differs from actual shown outcome', async t => {
  const directory = await fixture(t);
  const f = host(directory); await f.session.start();
  await fs.writeFile(path.join(directory, `${threadId}.lock`), 'unknown');
  f.renderers[0].onUserClose(); await f.session.close();
  assert.ok(f.diagnostics.length > 0);
  const next = host(directory); await next.session.start();
  assert.equal(next.renderers.length, 0);
  assert.deepEqual(await next.session.showStatusWindow(), { shown: false });
  await next.session.close();
  await fs.unlink(path.join(directory, `${threadId}.lock`));
  const failed = host(directory, { rendererFactory: async () => { throw Error('PRIVATE'); } });
  assert.deepEqual(await failed.session.showStatusWindow(), { shown: false });
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, `${threadId}.json`))).hidden, false);
  await failed.session.close();
  assert.ok([...f.diagnostics, ...next.diagnostics, ...failed.diagnostics].every(value => !value.includes('PRIVATE')));
});

test('explicit show waits pending close, coalesces, retains projection, and parent close fences late ready', async t => {
  const directory = await fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = host(directory); await f.session.start();
  f.renderers[0].close = () => gate;
  f.renderers[0].onUserClose();
  const show = f.session.showStatusWindow();
  await delay(); assert.equal(f.renderers.length, 1);
  release(); assert.deepEqual(await show, { shown: true });
  const stale = f.renderers[0]; stale.onUserClose();
  await f.session.close();
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, `${threadId}.json`))).hidden, false);
  let ready;
  const pending = new Promise(resolve => { ready = resolve; });
  let renders = 0, reaped = 0;
  const late = host(directory, { rendererFactory: async () => { renders++; return pending; } });
  const opening = late.session.showStatusWindow();
  while (!renders) await delay();
  const closing = late.session.close();
  ready({ shown: Promise.resolve(true), write() { assert.fail('closed parent cannot render'); }, async close() { reaped++; } });
  assert.deepEqual(await opening, { shown: false }); await closing; assert.equal(reaped, 1);
});

test('SIMULATED owned native form emits user marker only after button or SC_CLOSE; EOF/programmatic/crash refuse', {
  skip: process.platform !== 'win32' ? 'requires Windows WinForms' : false
}, async t => {
  const directory = await fixture(t);
  let compiler;
  for (const framework of ['Framework64', 'Framework']) {
    const candidate = path.join(process.env.SystemRoot, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    try { await fs.access(candidate); compiler = candidate; break; } catch {}
  }
  assert.ok(compiler);
  const probe = path.join(directory, 'Probe.cs'), exe = path.join(directory, 'Probe.exe');
  await fs.writeFile(probe, `using System; using System.Reflection; using System.Windows.Forms;
class Probe {
 [STAThread] static void Main(string[] args) {
  Application.EnableVisualStyles();
  Form f=(Form)Activator.CreateInstance(typeof(AgentStatusWindow),true);
  bool canceled=false;
  f.FormClosing+=delegate(object sender,FormClosingEventArgs e) {
   if(args[0]=="race-button" || args[0]=="race-system") {
    Console.WriteLine("SIMULATED_CLOSE_LATCHED"); Console.Out.Flush();
    typeof(AgentStatusWindow).GetMethod("ReadInput",BindingFlags.NonPublic|BindingFlags.Instance).Invoke(f,null);
   }
   if(args[0]=="cancel" && !canceled) { canceled=true; e.Cancel=true; }
  };
  Timer timer=new Timer(); timer.Interval=100;
  timer.Tick+=delegate { timer.Stop();
   if(args[0]=="cancel" && canceled) { f.Close(); return; }
   if(args[0]=="button" || args[0]=="race-button" || args[0]=="cancel") {
    typeof(Control).GetMethod("OnClick",BindingFlags.NonPublic|BindingFlags.Instance).Invoke(typeof(AgentStatusWindow).GetField("closeWindow",BindingFlags.NonPublic|BindingFlags.Instance).GetValue(f),new object[]{EventArgs.Empty});
    if(args[0]=="cancel") timer.Start();
   }
   else if(args[0]=="system" || args[0]=="race-system") { Message m=Message.Create(f.Handle,0x112,new IntPtr(0xF060),IntPtr.Zero); object[] a={m}; typeof(AgentStatusWindow).GetMethod("WndProc",BindingFlags.NonPublic|BindingFlags.Instance).Invoke(f,a); }
   else if(args[0]=="programmatic") f.Close();
  };
  f.Shown+=delegate { timer.Start(); }; Application.Run(f); timer.Dispose();
 }
}`);
  const compiled = spawnSync(compiler, ['/nologo', '/target:winexe', '/langversion:5', '/codepage:65001', '/main:Probe',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
    `/out:${exe}`, path.join(project, 'src/status-window/AgentStatusWindow.cs'), probe],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  for (const action of ['button', 'system', 'race-button', 'race-system', 'cancel', 'programmatic', 'eof', 'invalid-input', 'crash']) {
    await t.test(action, async () => {
      const child = spawn(exe, [action], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '', timedOut = false;
      const signals = [];
      const parser = windows.createWindowSignalParser(signal => signals.push(signal));
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 4000);
      child.stdin.on('error', () => {}); child.stderr.resume();
      child.stdout.on('data', chunk => {
        parser.push(chunk);
        output += chunk;
        if (output.includes('SIMULATED_CLOSE_LATCHED')) child.stdin.end();
        if (output.includes('ATC_WINDOW_SHOWN_V1')) {
          if (action === 'eof') child.stdin.end();
          if (action === 'invalid-input') child.stdin.end(Buffer.from([0xff]));
          if (action === 'crash') child.kill();
        }
      });
      const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
      clearTimeout(timer); child.stdin.destroy();
      assert.equal(timedOut, false, 'owned form exits without fallback timeout');
      const lines = output.trim().split(/\r?\n/);
      assert.equal(lines.filter(x => x === 'ATC_WINDOW_SHOWN_V1').length, 1, 'actual Shown ACK');
      assert.equal(lines.filter(x => x === 'ATC_WINDOW_USER_CLOSED_V1').length,
        ['button', 'system', 'race-button', 'race-system'].includes(action) ? 1 : 0);
      assert.deepEqual(signals, ['button', 'system', 'race-button', 'race-system'].includes(action) ? ['shown', 'user_closed'] : ['shown'],
        'actual owned C# pipe traverses the production bounded parser');
      if (action !== 'crash') assert.equal(code, 0);
    });
  }
});

test('legacy sole cancellation returns exact shape before slow owned cleanup', async t => {
  const created = Promise.withResolvers(), closing = Promise.withResolvers(), cleanup = Promise.withResolvers();
  const f = host(await fixture(t), {rendererFactory: async () => {
    created.resolve();
    return {shown: new Promise(() => {}), write() {}, close() { closing.resolve(); return cleanup.promise; }};
  }});
  const abort = new AbortController();
  const pending = f.session.showStatusWindow({signal: abort.signal});
  try {
    await created.promise;
    abort.abort();
    assert.deepEqual(await promptly(pending), {shown: false});
    await promptly(closing.promise);
  } finally {
    cleanup.resolve({cleanupFailed: false});
    await f.session.close();
  }
});
