import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createManager, endpointFor, requestManager } from '../src/multi-chat-manager.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = path.join(root, '.cache');
const execFileAsync = promisify(execFile);

async function eventually(check, ms = 1500) {
  const until = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < until, 'bounded condition deadline');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('review: display accepts within legacy deadline with exact contract, without claiming visibility', async () => {
  const address = endpoint(); let options, release, factories = 0, closes = 0;
  const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 1000,
    rendererFactory: async input => {
      options = input; factories++;
      return { shown: factories === 1 ? Promise.resolve(true) : new Promise(resolve => { release = resolve; }),
        write() {}, async close() { closes++; return { cleanupFailed: false }; } };
    } });
  try {
    await manager.start(); options.onClose();
    const response = await requestManager({ op: 'display' }, { endpoint: address, timeoutMs: 500 });
    assert.deepEqual(response, { ok: true });
    await eventually(() => factories === 2);
    assert.equal(manager.getDisplayStatus().available, false, 'acceptance is not Shown');
    release(true);
    await eventually(() => manager.getDisplayStatus().available);
    assert.deepEqual(await requestManager({ op: 'display' }, { endpoint: address }), { ok: true });
  } finally { release?.(false); await bounded(manager.close()); }
  assert.equal(closes, 2);
});

for (const ack of ['missing', 'false', 'timeout']) {
  test(`review: ${ack} ACK never establishes visible status`, async () => {
    const address = endpoint(); let closes = 0;
    const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 50,
      rendererFactory: async () => ({
        ...(ack === 'missing' ? {} : { shown: ack === 'false' ? Promise.resolve(false) : new Promise(() => {}) }),
        write() {}, async close() { closes++; return { cleanupFailed: false }; }
      }) });
    try {
      await bounded(manager.start());
      assert.equal(manager.getDisplayStatus().available, false);
      assert.deepEqual(await requestManager({ op: 'display' }, { endpoint: address }), { ok: true });
    } finally { await bounded(manager.close()); }
    assert.ok(closes >= 1);
  });
}

for (const stale of [false, true]) {
  test(`review: close marker ${stale ? 'after cleanup is stale' : 'during cleanup retains ownership'}`, async () => {
    const address = endpoint(); let old, release, closes = 0, factories = 0;
    const cleaning = new Promise(resolve => { release = resolve; });
    const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 300,
      rendererFactory: async input => {
        if (++factories === 1) old = input;
        return { shown: Promise.resolve(true), write() {}, async close() {
          if (++closes === 1) await cleaning;
          return { cleanupFailed: false };
        } };
      } });
    try {
      await manager.start(); old.onClose();
      const displaying = requestManager({ op: 'display' }, { endpoint: address }).catch(() => null);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(factories, 1, 'no construction during owned cleanup');
      if (stale) {
        release(); await displaying; await eventually(() => factories === 2 && manager.getDisplayStatus().available);
        old.onUserClose();
        assert.deepEqual(await requestManager({ op: 'ping' }, { endpoint: address }), { ok: true });
      } else {
        old.onUserClose(); release();
        assert.deepEqual(await bounded(manager.close()), { cleanupFailed: false });
        await displaying;
        assert.equal(factories, 1);
        await assert.rejects(requestManager({ op: 'ping' }, { endpoint: address }));
      }
    } finally { release(); await bounded(manager.close()); }
    assert.equal(closes, factories, 'all owned renderers reaped');
  });
}

function endpoint() {
  mkdirSync(cache, { recursive: true });
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\atc-test-${randomUUID()}`
    : path.join(cache, `t-${randomBytes(6).toString('hex')}.sock`);
}

function bounded(promise, ms = 2000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('test deadline exceeded')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

test('rejects arbitrary operations and fields; secondary asks primary to display', async () => {
  const address = endpoint();
  const frames = [];
  let factories = 0;
  let onClose;
  const factory = async (options) => {
    factories++;
    onClose = options.onClose;
    return { write: (frame) => frames.push(frame), close: async () => ({ cleanupFailed: false }) };
  };
  const first = createManager({ endpoint: address, rendererFactory: factory });
  const second = createManager({ endpoint: address, rendererFactory: factory });
  try {
    assert.deepEqual(await first.start(), { primary: true });
    assert.equal((await requestManager({ op: 'quit' }, { endpoint: address })).ok, false);
    assert.equal((await requestManager({ op: 'ping', command: 'anything' }, { endpoint: address })).ok, false);
    assert.deepEqual(await second.start(), { primary: false });
    assert.equal(factories, 1);
    assert.equal((await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot.displayRequest, 1);
    assert.equal(frames.at(-1).displayRequest, 1);
    onClose();
    await first.close();
    await assert.rejects(requestManager({ op: 'ping' }, { endpoint: address }));
  } finally {
    await second.close();
    await first.close();
  }
});

test('concurrent starts elect one primary and request its display', async () => {
  const address = endpoint();
  let factories = 0;
  const factory = async () => {
    factories++;
    return { write() {}, close: async () => ({ cleanupFailed: false }) };
  };
  const managers = [
    createManager({ endpoint: address, rendererFactory: factory }),
    createManager({ endpoint: address, rendererFactory: factory }),
  ];
  try {
    const results = await bounded(Promise.all(managers.map((manager) => manager.start())));
    assert.deepEqual(results.map((result) => result.primary).sort(), [false, true]);
    assert.equal(factories, 1);
    assert.equal((await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot.displayRequest, 1);
    const primary = managers[results.findIndex((result) => result.primary)];
    const secondary = managers[results.findIndex((result) => !result.primary)];
    await bounded(secondary.close());
    assert.equal((await requestManager({ op: 'ping' }, { endpoint: address })).ok, true);
    await bounded(primary.close());
    await assert.rejects(requestManager({ op: 'ping' }, { endpoint: address }));
  } finally {
    await bounded(Promise.all(managers.map((manager) => manager.close())));
  }
});

test('immediate close waits for startup cleanup and leaves no listener or late renderer', async () => {
  const address = endpoint();
  const managerUrl = pathToFileURL(path.join(root, 'src', 'multi-chat-manager.mjs')).href;
  const script = `
    import assert from 'node:assert/strict';
    import { createManager, requestManager } from ${JSON.stringify(managerUrl)};
    const address = ${JSON.stringify(address)};
    let rendererClosed = 0;
    let closed = false;
    let appearedAfterClose = false;
    const manager = createManager({ endpoint: address, rendererFactory: async () => {
      if (closed) appearedAfterClose = true;
      return { write() {}, close: async () => { rendererClosed++; return { cleanupFailed: false }; } };
    } });
    const start = manager.start();
    const close = manager.close().then((result) => { closed = true; return result; });
    const [started, result] = await Promise.allSettled([start, close]);
    assert.equal(result.status, 'fulfilled');
    assert.deepEqual(result.value, { cleanupFailed: false });
    assert.equal(appearedAfterClose, false);
    if (started.status === 'fulfilled' && started.value.primary) assert.equal(rendererClosed, 1);
    await assert.rejects(requestManager({ op: 'ping' }, { endpoint: address, timeoutMs: 200 }));
    assert.deepEqual(await manager.close(), result.value);
    await assert.rejects(manager.start());
  `;
  await execFileAsync(process.execPath, ['--input-type=module', '--eval', script], {
    timeout: 2500, windowsHide: true,
  });
});

test('close aggregates cleanup failure from a pending renderer exactly once', async () => {
  const address = endpoint();
  let release;
  let entered;
  const factoryEntered = new Promise((resolve) => { entered = resolve; });
  const pendingRenderer = new Promise((resolve) => { release = resolve; });
  let closeCount = 0;
  const manager = createManager({ endpoint: address, rendererFactory: async () => {
    entered();
    return pendingRenderer;
  } });
  const start = manager.start();
  try {
    await bounded(factoryEntered);
    let closeSettled = false;
    const closing = manager.close().then((result) => {
      closeSettled = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closeSettled, false);
    release({ write() {}, close: async () => {
      closeCount++;
      return { cleanupFailed: true };
    } });
    const [, result] = await bounded(Promise.all([start, closing]));
    assert.deepEqual(result, { cleanupFailed: true });
    assert.equal(closeCount, 1);
    assert.deepEqual(await bounded(manager.close()), result);
    await assert.rejects(manager.start());
    await assert.rejects(requestManager({ op: 'ping' }, { endpoint: address }));
  } finally {
    release?.({ write() {}, close: async () => ({ cleanupFailed: true }) });
    await bounded(Promise.allSettled([start, manager.close()]));
  }
});

test('malformed frames are rejected and disconnects do not stop the service', async () => {
  const address = endpoint();
  const manager = createManager({ endpoint: address, rendererFactory: async () => ({
    write() {}, close: async () => ({ cleanupFailed: false }),
  }) });
  try {
    await manager.start();
    const response = await new Promise((resolve, reject) => {
      const socket = net.createConnection(address, () => socket.write('{bad}\n'));
      let data = '';
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('end', () => resolve(JSON.parse(data)));
      socket.on('error', reject);
    });
    assert.deepEqual(response, { ok: false, error: 'invalid request' });
    assert.equal((await requestManager({ op: 'ping' }, { endpoint: address })).ok, true);
  } finally {
    await manager.close();
  }
});

test('endpoint is deterministic and scoped by user and project', () => {
  const first = endpointFor('C:\\project', 'alice', 'win32');
  assert.equal(first, endpointFor('c:\\PROJECT', 'alice', 'win32'));
  assert.notEqual(first, endpointFor('C:\\project', 'bob', 'win32'));
});

test('bridge IPC refuses extras, preserves exact external v1 and renders bridge-only v2 without Hook cards', async () => {
  const address = endpoint();
  const frames = [];
  const manager = createManager({ endpoint: address, rendererFactory: async () => ({
    write: frame => frames.push(frame), close: async () => ({ cleanupFailed: false })
  }) });
  try {
    await manager.start();
    const before = (await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot;
    const at = new Date().toISOString();
    const report = { threadId: '18610d20-1848-4d5c-9a60-a479b8e7ebcc',
      instanceId: randomUUID(), sequence: 1, startedAt: at, sentAt: at,
      state: 'responsive', lastConfirmedAt: at, referenceState: 'unverified', lastReferenceAt: null };
    assert.equal((await requestManager({ op: 'bridge', report: { ...report, body: 'secret' } }, { endpoint: address })).ok, false);
    assert.equal((await requestManager({ op: 'bridge', report }, { endpoint: address })).ok, true);
    const after = (await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot;
    assert.deepEqual({ ...after, generatedAt: before.generatedAt }, before);
    assert.deepEqual(Object.keys(after).sort(), ['kind', 'version', 'generatedAt', 'displayRequest', 'sessions', 'capacity'].sort());
    assert.equal(after.version, 1);
    assert.equal(frames.at(-1).version, 2);
    assert.equal(frames.at(-1).bridges[0].state, 'responsive');
    assert.deepEqual(frames.at(-1).sessions, []);
  } finally { await manager.close(); }
});

test('manager restart is empty and next fresh report cannot revive expired evidence', async () => {
  const address = endpoint();
  let now = 1800000000000;
  const at = () => new Date(now).toISOString();
  const options = { endpoint: address, clock: () => new Date(now), rendererFactory: async () => ({
    write() {}, async close() { return { cleanupFailed: false }; }
  }) };
  let manager = createManager(options);
  const report = { threadId: '18610d20-1848-4d5c-9a60-a479b8e7ebcc', instanceId: randomUUID(),
    sequence: 1, startedAt: at(), sentAt: at(), state: 'responsive', lastConfirmedAt: at(),
    referenceState: 'verified', lastReferenceAt: at() };
  try {
    await assert.rejects(requestManager({ op: 'bridge', report }, { endpoint: address }));
    await manager.start();
    assert.equal((await requestManager({ op: 'bridge', report }, { endpoint: address })).ok, true);
    await manager.close();
    now += 16000;
    manager = createManager(options);
    await manager.start();
    assert.deepEqual(manager.displaySnapshot().bridges, []);
    assert.equal((await requestManager({ op: 'bridge', report }, { endpoint: address })).ok, false);
    assert.equal((await requestManager({ op: 'bridge', report: { ...report, sequence: 2, sentAt: at() } },
      { endpoint: address })).ok, true);
    const entry = manager.displaySnapshot().bridges[0];
    assert.equal(entry.state, 'unverified');
    assert.equal(entry.referenceState, 'unverified');
    assert.deepEqual(manager.snapshot().sessions, []);
  } finally { await manager.close(); }
});

test('IPC renderer exposes capacity rejection and controlled expiry without changing external v1', async () => {
  const address = endpoint();
  const frames = [];
  let now = 1800000000000;
  const manager = createManager({ endpoint: address, clock: () => new Date(now),
    rendererFactory: async () => ({ write: frame => frames.push(frame),
      close: async () => ({ cleanupFailed: false }) }) });
  try {
    await manager.start();
    const baseline = (await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot;
    const send = report => requestManager({ op: 'bridge', report }, { endpoint: address });
    const make = n => ({ threadId: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
      instanceId: '11111111-1111-1111-1111-111111111111', sequence: 1,
      startedAt: new Date(now).toISOString(), sentAt: new Date(now).toISOString(),
      state: 'responsive', lastConfirmedAt: new Date(now).toISOString(),
      referenceState: 'unverified', lastReferenceAt: null });
    for (let n = 0; n < 16; n++) assert.equal((await send(make(n))).ok, true);
    assert.equal((await send(make(16))).ok, false);
    assert.equal(frames.at(-1).bridgeCapacityFull, true);
    assert.equal(frames.at(-1).version, 2);
    assert.deepEqual(frames.at(-1).sessions, []);
    assert.deepEqual((await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot, baseline);
    now += 15000;
    await requestManager({ op: 'display' }, { endpoint: address });
    await eventually(() => frames.at(-1).bridgeCapacityFull === false);
    assert.deepEqual((await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot,
      { ...baseline, generatedAt: new Date(now).toISOString(), displayRequest: 1 });
  } finally { assert.deepEqual(await manager.close(), { cleanupFailed: false }); }
});

// Controlled renderer failures use only this test's random endpoint, never the default service.
for (const failure of ['exit', 'sync', 'async']) {
  test(`lifecycle: ${failure} renderer failure preserves owned bridge state until explicit recovery`, async () => {
    const address = endpoint();
    let options, fail = false, factories = 0, reaped = 0;
    const manager = createManager({ endpoint: address, rendererFactory: async input => {
      options = input; factories++;
      if (factories > 1) await new Promise(resolve => setTimeout(resolve, 25));
      return { write() { if (fail) {
        if (failure === 'sync') throw new Error('controlled write');
        if (failure === 'async') return Promise.reject(new Error('controlled write'));
      } }, async close() { reaped++; return { cleanupFailed: false }; } };
    } });
    try {
      await manager.start();
      const at = new Date().toISOString();
      const report = { threadId: randomUUID(), instanceId: randomUUID(), sequence: 1,
        startedAt: at, sentAt: at, state: 'responsive', lastConfirmedAt: at,
        referenceState: 'unverified', lastReferenceAt: null };
      await requestManager({ op: 'bridge', report }, { endpoint: address });
      const event = { sessionId: randomUUID(), project: 'SIMULATED lifecycle', event: 'UserPromptSubmit',
        turnId: randomUUID(), toolName: null, toolUseId: null, at, subagent: false };
      assert.equal((await requestManager({ op: 'hook', event }, { endpoint: address })).ok, true);
      const sessions = manager.snapshot().sessions;
      assert.equal(sessions.length, 1);
      fail = true;
      if (failure === 'exit') options.onClose();
      else await requestManager({ op: 'bridge', report: { ...report, sequence: 2 } }, { endpoint: address }).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal((await requestManager({ op: 'ping' }, { endpoint: address })).ok, true);
      assert.equal(manager.displaySnapshot().bridges[0].threadId, report.threadId);
      assert.deepEqual((await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot.sessions, sessions);
      assert.equal(manager.getDisplayStatus().available, false);
      assert.equal(factories, 1, 'no automatic reopening');
      assert.equal(reaped, 1);
      fail = false;
      const results = await Promise.all(Array.from({ length: 4 }, () =>
        requestManager({ op: 'display' }, { endpoint: address })));
      assert.ok(results.every(result => JSON.stringify(result) === '{"ok":true}'));
      await eventually(() => factories === 2);
      assert.equal(factories, 2, 'explicit concurrent recovery coalesced');
    } finally { await bounded(manager.close()); }
  });
}

test('lifecycle: explicit user close shuts down, generic close does not assert user intent', async () => {
  const address = endpoint(); let options;
  const manager = createManager({ endpoint: address, rendererFactory: async input => {
    options = input; return { write() {}, async close() { return { cleanupFailed: false }; } };
  } });
  try {
    await manager.start();
    assert.equal(typeof options.onUserClose, 'function');
    options.onUserClose();
    await bounded(manager.close());
    await assert.rejects(requestManager({ op: 'display' }, { endpoint: address }));
  } finally { await bounded(manager.close()); }
});

test('lifecycle: cleanup failure fences recovery and is reported without losing IPC', async () => {
  const address = endpoint(); let options, factories = 0;
  const manager = createManager({ endpoint: address, rendererFactory: async input => {
    options = input; factories++; return { write() {}, async close() { return { cleanupFailed: true }; } };
  } });
  try {
    await manager.start(); options.onClose();
    await new Promise(resolve => setTimeout(resolve, 20));
    const result = await requestManager({ op: 'display' }, { endpoint: address });
    assert.deepEqual(result, { ok: true });
    await eventually(() => manager.getDisplayStatus().cleanupFailed);
    assert.equal(factories, 1);
    assert.equal((await requestManager({ op: 'ping' }, { endpoint: address })).ok, true);
    const secondary = createManager({ endpoint: address, rendererFactory: async () => {
      assert.fail('secondary must never create another renderer');
    } });
    try { assert.deepEqual(await secondary.start(), { primary: false }); }
    finally { await secondary.close(); }
    assert.deepEqual(await bounded(manager.close()), { cleanupFailed: true });
  } finally { await bounded(manager.close()); }
});

test('lifecycle: shutdown aborts pending recovery and reaps late owned renderer', async () => {
  const address = endpoint(); let options, release, entered;
  let count = 0, lateCloses = 0, lateWrites = 0, recoverySignal;
  const gate = new Promise(resolve => { entered = resolve; });
  const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 100, rendererFactory: async input => {
    if (++count === 1) { options = input; return { write() {}, async close() { return { cleanupFailed: false }; } }; }
    recoverySignal = input.signal; entered();
    return new Promise(resolve => { release = resolve; });
  } });
  try {
    await manager.start(); options.onClose();
    const displaying = requestManager({ op: 'display' }, { endpoint: address }).catch(() => null);
    await bounded(gate);
    const closing = manager.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(recoverySignal.aborted, true);
    release({ write() { lateWrites++; }, async close() { lateCloses++; return { cleanupFailed: false }; } });
    assert.deepEqual(await bounded(closing), { cleanupFailed: false });
    await displaying;
    assert.equal(lateCloses, 1);
    assert.equal(lateWrites, 0);
    assert.equal(count, 2);
  } finally { release?.({ write() {}, async close() { return { cleanupFailed: false }; } }); await bounded(manager.close()); }
});

test('lifecycle: hung renderer cleanup is bounded and prevents recreation', async () => {
  const address = endpoint(); let options, count = 0;
  const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 60, rendererFactory: async input => {
    options = input; count++; return { write() {}, close: () => new Promise(() => {}) };
  } });
  try {
    await manager.start(); options.onClose();
    const result = await bounded(requestManager({ op: 'display' }, { endpoint: address }));
    assert.deepEqual(result, { ok: true });
    await eventually(() => manager.getDisplayStatus().cleanupFailed);
    assert.equal(count, 1);
    assert.deepEqual(await bounded(manager.close()), { cleanupFailed: true });
  } finally { await bounded(manager.close()); }
});

test('lifecycle: explicit display waits for prior cleanup before creating one renderer', async () => {
  const address = endpoint(); let options, release, closes = 0, factories = 0;
  const cleaning = new Promise(resolve => { release = resolve; });
  const manager = createManager({ endpoint: address, rendererFactory: async input => {
    options = input; factories++;
    return { write() {}, async close() { if (++closes === 1) await cleaning; return { cleanupFailed: false }; } };
  } });
  try {
    await manager.start(); options.onClose();
    const requests = [1, 2].map(() => requestManager({ op: 'display' }, { endpoint: address }));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(factories, 1, 'cleanup barrier still holds');
    assert.equal((await requestManager({ op: 'ping', extra: true }, { endpoint: address })).ok, false);
    assert.equal((await requestManager({ op: 'snapshot' }, { endpoint: address })).snapshot.version, 1);
    release();
    assert.ok((await Promise.all(requests)).every(result => JSON.stringify(result) === '{"ok":true}'));
    await eventually(() => factories === 2);
    assert.equal(factories, 2);
  } finally { release(); await bounded(manager.close()); }
});

test('lifecycle: acknowledged display survives normal client disconnect without claiming visibility', async () => {
  const address = endpoint(); let options, release, entered, recoverySignal, count = 0, lateCloses = 0, lateWrites = 0;
  const gate = new Promise(resolve => { entered = resolve; });
  const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 100, rendererFactory: async input => {
    if (++count === 1) { options = input; return { write() {}, async close() { return { cleanupFailed: false }; } }; }
    recoverySignal = input.signal; entered();
    return new Promise(resolve => { release = resolve; });
  } });
  let client;
  try {
    await manager.start(); options.onClose();
    client = net.createConnection(address, () => client.write('{"op":"display"}\n'));
    client.on('error', () => {});
    const accepted = new Promise(resolve => client.once('data', chunk => { assert.deepEqual(JSON.parse(chunk), { ok: true }); resolve(); }));
    await bounded(gate); await bounded(accepted); client.destroy();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(recoverySignal.aborted, false);
    release({ write() { lateWrites++; }, async close() { lateCloses++; return { cleanupFailed: false }; } });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(lateCloses, 0);
    assert.ok(lateWrites >= 1);
    assert.equal(manager.getDisplayStatus().available, false);
    assert.equal(count, 2);
    assert.equal((await requestManager({ op: 'ping' }, { endpoint: address })).ok, true);
  } finally { client?.destroy(); release?.({ write() {}, async close() { return { cleanupFailed: false }; } }); await bounded(manager.close()); }
});

test('lifecycle: hung creation is bounded, fences recreation and reaps eventual owned renderer', async () => {
  const address = endpoint(); let release, count = 0, reaped = 0, lateWrites = 0;
  const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 60, rendererFactory: () => {
    count++; return new Promise(resolve => { release = resolve; });
  } });
  try {
    assert.deepEqual(await bounded(manager.start()), { primary: true });
    assert.deepEqual(manager.getDisplayStatus(), { available: false, cleanupFailed: true });
    assert.deepEqual(await requestManager({ op: 'display' }, { endpoint: address }), { ok: true });
    assert.equal(count, 1);
    release({ write() { lateWrites++; }, async close() { reaped++; return { cleanupFailed: false }; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reaped, 1);
    assert.equal(lateWrites, 0);
  } finally { release?.({ write() {}, async close() { return { cleanupFailed: false }; } }); await bounded(manager.close()); }
});

test('lifecycle: asynchronous hung write is single-flight and degrades within deadline', async () => {
  const address = endpoint(); let writes = 0, reaped = 0;
  const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 60, rendererFactory: async () => ({
    write() { writes++; return new Promise(() => {}); }, async close() { reaped++; return { cleanupFailed: false }; }
  }) });
  try {
    await manager.start();
    for (let n = 0; n < 3; n++) await requestManager({ op: 'display' }, { endpoint: address });
    assert.equal(writes, 1);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(manager.getDisplayStatus().available, false);
    assert.equal(reaped, 1);
    assert.equal((await requestManager({ op: 'ping' }, { endpoint: address })).ok, true);
  } finally { await bounded(manager.close()); }
});

test('lifecycle: rejected factory owns no renderer and explicit later display can recover', async () => {
  const address = endpoint(); let count = 0;
  const manager = createManager({ endpoint: address, rendererFactory: async () => {
    if (++count === 1) throw new Error('controlled setup rejection before renderer exists');
    return { write() {}, async close() { return { cleanupFailed: false }; } };
  } });
  try {
    await manager.start();
    assert.deepEqual(manager.getDisplayStatus(), { available: false, cleanupFailed: false });
    assert.deepEqual(await requestManager({ op: 'display' }, { endpoint: address }), { ok: true });
    await eventually(() => count === 2);
    assert.equal(count, 2);
  } finally { await bounded(manager.close()); }
});

for (const failure of ['failed', 'timeout']) {
  test(`review late: user close after ${failure} cleanup retains ownership`, async () => {
    const address = endpoint(); let options, factories = 0, closes = 0;
    const manager = createManager({ endpoint: address, lifecycleTimeoutMs: 45,
      rendererFactory: async input => {
        options = input; factories++;
        return { shown: Promise.resolve(true), write() {}, close() {
          closes++;
          return failure === 'failed' ? Promise.resolve({ cleanupFailed: true }) : new Promise(() => {});
        } };
      } });
    try {
      await manager.start(); options.onClose();
      await eventually(() => manager.getDisplayStatus().cleanupFailed);
      assert.deepEqual(await requestManager({ op: 'display' }, { endpoint: address }), { ok: true });
      assert.deepEqual(await requestManager({ op: 'ping' }, { endpoint: address }), { ok: true });
      options.onUserClose();
      await new Promise(resolve => setTimeout(resolve, 30));
      await assert.rejects(requestManager({ op: 'ping' }, { endpoint: address }), 'late owned user close must stop IPC');
      assert.deepEqual(await bounded(manager.close()), { cleanupFailed: true });
      assert.equal(factories, 1); assert.equal(closes, 1);
      options.onUserClose();
    } finally { await bounded(manager.close()); }
  });
}
