import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDesktopChatSession } from "../src/desktop-chat-session.mjs";
import { createStatusWindow } from '../src/status-window.mjs';

const CACHE = fileURLToPath(new URL("../.cache/", import.meta.url));
const THREAD = "18610d20-1848-4d5c-9a60-a479b8e7ebcc";
const OTHER_THREAD = "01a1b903-df4b-7fa2-becf-0f84ea899391";
const MARKER = "PRIVATE_SESSION_DIAGNOSTIC";
const TOOLS = [
  "list_capabilities", "refresh_capabilities", "compare_capabilities",
  "select_capability", "report_capability_use", "report_task_status"
];
const binding = threadId => ({
  threadId, bindingSource: "host_tool_context", controlLevel: "advice_only"
});

test('local explicit show coalesces strict SDK request and never reconnects; validates ACK and closed fence', async () => {
  const f = fixture();
  try {
    assert.equal(typeof f.session.showStatusWindow, 'function', 'local explicit show exists');
    const gate = deferred(); let requests = 0;
    f.client.request = async (request, schema) => {
      requests++; assert.deepEqual(request, { method: 'atc/status-window/show', params: {} });
      assert.ok(schema); return gate.promise;
    };
    const a = f.session.showStatusWindow(), b = f.session.showStatusWindow();
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve({ shown: true });
    assert.deepEqual(await a, { shown: true }); assert.deepEqual(await b, { shown: true });
    assert.equal(requests, 1); assert.equal(f.calls.filter(([name]) => name === 'connect').length, 1);
    f.client.request = async () => ({ shown: true, raw: MARKER });
    await assert.rejects(f.session.showStatusWindow(), error => error.code === 'DESKTOP_SHOW_FAILED');
    const late = deferred(); f.client.request = () => late.promise;
    const showing = f.session.showStatusWindow(); await new Promise(resolve => setImmediate(resolve));
    await f.session.close(); late.resolve({ shown: true });
    await assert.rejects(showing); await assert.rejects(f.session.showStatusWindow());
  } finally { await f.session.close(); }
});

test('explicit show leaves unknown saved mode bytes untouched and keeps ping/reporting usable', async () => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const f = fixture();
  try {
    const record = join(f.modeStateDirectory, `${THREAD}.json`);
    const bytes = '{"version":1,"mode":"UNKNOWN"}';
    await writeFile(record, bytes);
    await assert.rejects(f.session.getMode(), error => error.code === 'DESKTOP_MODE_STORAGE_FAILED');
    f.client.request = async () => ({ shown: false });
    f.client.ping = async () => ({});
    assert.deepEqual(await f.session.showStatusWindow(), { shown: false });
    await f.session.probeBridge();
    await f.session.call('list_capabilities', {});
    assert.equal(await readFile(record, 'utf8'), bytes);
    assert.equal(f.session.getBridge().state, 'responsive');
  } finally { await f.session.close(); }
});

test('local show rejects any options before creating resources', async () => {
  const f = fixture();
  f.client.request = async () => ({ shown: true });
  try {
    for (const options of [{ target: OTHER_THREAD }, { path: MARKER }, {}, null])
      await assert.rejects(f.session.showStatusWindow(options));
    assert.deepEqual(f.calls, []);
  } finally { await f.session.close(); }
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture({ threadId = THREAD, connect, names = TOOLS, bridgeOptions = {} } = {}) {
  mkdirSync(CACHE, { recursive: true });
  const modeStateDirectory = mkdtempSync(join(CACHE, "desktop-session-test-"));
  const calls = [];
  const response = {
    isError: true,
    content: [{ type: "text", text: "server validation result" }],
    structuredContent: { error: { code: "INVALID_INPUT" } }
  };
  const transport = { async close() { calls.push(["transport.close"]); } };
  const client = {
    async connect(value) {
      calls.push(["connect", value]);
      if (connect) await connect();
    },
    async listTools() {
      calls.push(["listTools"]);
      return { tools: names.map(name => ({ name, inputSchema: { type: "object" } })) };
    },
    async callTool(request) { calls.push(["callTool", request]); return response; },
    async close() { calls.push(["client.close"]); }
  };
  const session = createDesktopChatSession({
    threadId,
    modeStateDirectory,
    bridgeIntervalMs: 0,
    reportBridge: async () => {},
    ...bridgeOptions,
    clientFactory() { calls.push(["clientFactory"]); return client; },
    transportFactory(options) {
      calls.push(["transportFactory", options]);
      return transport;
    }
  });
  const close = session.close;
  session.close = async () => {
    try {
      return await close();
    } finally {
      rmSync(modeStateDirectory, { recursive: true, force: true });
    }
  };
  return { session, calls, response, client, transport, modeStateDirectory };
}

test("desktop session rejects invalid host UUIDs before creating either resource", async () => {
  const messages = [];
  for (const threadId of [
    undefined, null, "", [], { threadId: THREAD }, MARKER,
    `thread://${THREAD}?hostId=local`, THREAD + "\n"
  ]) {
    let created = 0;
    await assert.rejects(async () => {
      const session = createDesktopChatSession({
        threadId,
        clientFactory() { created++; throw Error(MARKER); },
        transportFactory() { created++; throw Error(MARKER); }
      });
      await session.start();
    }, error => {
      assert.equal(typeof error.message, "string");
      assert.ok(error.message.length > 0);
      assert.doesNotMatch(error.message, /PRIVATE|thread:\/\/|18610d20/);
      messages.push(error.message);
      return true;
    });
    assert.equal(created, 0);
  }
  assert.equal(new Set(messages).size, 1, "invalid host bindings use a fixed diagnostic");
});

test('transport close fences cached startup and late ping; errors alone do not end a session', async () => {
  const reports = [];
  const pending = deferred();
  const f = fixture({ bridgeOptions: { reportBridge: async value => reports.push(value) } });
  try {
    await f.session.start();
    f.client.ping = () => pending.promise;
    const probe = f.session.probeBridge();
    f.client.onerror?.(Error(MARKER));
    assert.notEqual(f.session.getBridge().state, 'ended');
    f.client.onclose();
    pending.resolve({});
    await probe;
    assert.equal(f.session.getBridge().state, 'ended');
    await assert.rejects(f.session.start());
    await assert.rejects(f.session.call('list_capabilities', {}));
    assert.equal(reports.at(-1).state, 'ended');
  } finally { await f.session.close(); }
});

test('communication and current root reference expire independently; globals are checked each time', async () => {
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  let now = 1800000000000;
  const reports = [];
  const f = fixture({ bridgeOptions: {
    bridgeClock: () => new Date(now), reportBridge: async value => reports.push(value)
  } });
  try {
    globalThis.nodeRepl = { requestMeta: { threadId: THREAD.toUpperCase() } };
    globalThis.atcDesktop = f.session;
    await f.session.start();
    let pingOptions;
    f.client.ping = async options => { pingOptions = options; return {}; };
    await f.session.probeBridge();
    assert.equal(pingOptions.timeout, 2500);
    assert.equal(f.session.getBridge().state, 'responsive');
    assert.equal(f.session.getBridge().referenceState, 'verified');
    delete globalThis.nodeRepl;
    now += 16000;
    await f.session.probeBridge();
    assert.equal(f.session.getBridge().state, 'responsive');
    assert.equal(f.session.getBridge().referenceState, 'unverified');
    f.client.ping = async () => { throw Error(MARKER); };
    await f.session.probeBridge();
    assert.equal(f.session.getBridge().state, 'unverified');
    assert.ok(reports.every(value => !JSON.stringify(value).includes(MARKER)));
  } finally {
    for (const name of ['nodeRepl', 'atcDesktop']) {
      if (globals[name]) Object.defineProperty(globalThis, name, globals[name]);
      else delete globalThis[name];
    }
    await f.session.close();
  }
});

test("desktop session rejects unknown and nonstring tools before lazy creation", async () => {
  const f = fixture();
  try {
    assert.deepEqual(f.calls, []);
    for (const name of ["unknown_tool", "../" + MARKER, "", null, undefined, [], ["list_capabilities"]]) {
      await assert.rejects(async () => f.session.call(name, {}));
    }
    assert.deepEqual(f.calls, []);
    await f.session.start();
    const before = f.calls.length;
    await assert.rejects(async () => f.session.call("unknown_tool", {}));
    assert.equal(f.calls.length, before, "a connected session must enforce the same allowlist");
  } finally {
    await f.session.close();
  }
});

test('only synchronous method entry refreshes reference, never background ping or cached identity', async () => {
  const descriptors = Object.getOwnPropertyDescriptors(globalThis);
  let now = 1800000000000;
  const f = fixture({ bridgeOptions: { bridgeClock: () => new Date(now) } });
  try {
    Object.defineProperty(globalThis, 'nodeRepl', { configurable: true, writable: true,
      value: { requestMeta: { threadId: THREAD } } });
    Object.defineProperty(globalThis, 'atcDesktop', { configurable: true, writable: true, value: f.session });
    await f.session.start();
    f.client.ping = async () => ({});
    const original = f.session.getBridge();
    now += 10000;
    let metadataReads = 0;
    Object.defineProperty(globalThis, 'nodeRepl', { configurable: true,
      get() { metadataReads++; throw Error('background must not read request metadata'); } });
    await f.session.probeBridge();
    assert.equal(metadataReads, 0);
    assert.equal(f.session.getBridge().lastReferenceAt, original.lastReferenceAt);
    Object.defineProperty(globalThis, 'nodeRepl', { configurable: true, writable: true,
      value: { requestMeta: { threadId: THREAD } } });
    await f.session.probeBridge();
    assert.equal(f.session.getBridge().lastReferenceAt, original.lastReferenceAt);
    const communication = f.session.getBridge().lastConfirmedAt;
    now += 1000;
    await f.session.getMode();
    assert.equal(f.session.getBridge().lastReferenceAt, new Date(now).toISOString());
    assert.equal(f.session.getBridge().lastConfirmedAt, communication);
    now += 1000;
    await f.session.call('list_capabilities', {});
    assert.equal(f.session.getBridge().lastReferenceAt, new Date(now).toISOString());
    assert.equal(f.session.getBridge().lastConfirmedAt, communication);
    globalThis.nodeRepl.requestMeta.threadId = OTHER_THREAD;
    await f.session.getMode();
    assert.equal(f.session.getBridge().referenceState, 'unverified');
    globalThis.nodeRepl.requestMeta.threadId = THREAD;
    globalThis.atcDesktop = {};
    await f.session.getMode();
    assert.equal(f.session.getBridge().referenceState, 'unverified');
    globalThis.atcDesktop = f.session;
    await f.session.getMode();
    delete globalThis.nodeRepl;
    now += 15000;
    await f.session.probeBridge();
    assert.equal(f.session.getBridge().referenceState, 'unverified');
    assert.equal(f.session.getBridge().state, 'responsive');
    Object.defineProperty(globalThis, 'nodeRepl', { configurable: true, get() { throw Error(MARKER); } });
    await f.session.getMode();
    assert.equal(f.session.getBridge().referenceState, 'unverified');
  } finally {
    for (const name of ['nodeRepl', 'atcDesktop']) {
      if (descriptors[name]) Object.defineProperty(globalThis, name, descriptors[name]);
      else delete globalThis[name];
    }
    await f.session.close();
  }
});

test('startup captures reference before asynchronous handshake and cannot recapture later identity', async () => {
  const descriptors = Object.getOwnPropertyDescriptors(globalThis);
  let now = 1800000000000;
  const ready = deferred();
  const f = fixture({ connect: () => ready.promise, bridgeOptions: { bridgeClock: () => new Date(now) } });
  try {
    Object.defineProperty(globalThis, 'nodeRepl', { configurable: true, writable: true,
      value: { requestMeta: { threadId: THREAD } } });
    Object.defineProperty(globalThis, 'atcDesktop', { configurable: true, writable: true, value: f.session });
    const starting = f.session.start();
    delete globalThis.nodeRepl;
    now += 16000;
    ready.resolve();
    await starting;
    assert.equal(f.session.getBridge().lastReferenceAt, new Date(now - 16000).toISOString());
    assert.equal(f.session.getBridge().referenceState, 'unverified');
    assert.equal(f.session.getBridge().state, 'responsive');
  } finally {
    for (const name of ['nodeRepl', 'atcDesktop']) {
      if (descriptors[name]) Object.defineProperty(globalThis, name, descriptors[name]);
      else delete globalThis[name];
    }
    await f.session.close();
  }
});

test('closed fake renderer and unavailable manager do not stop ping, reporting or six tools', async () => {
  let onClose;
  let opens = 0;
  let writes = 0;
  const reports = [];
  const window = createStatusWindow({ threadId: THREAD, statusRefreshIntervalMs: 0,
    rendererFactory: async options => {
      opens++;
      onClose = options.onClose;
      return { write() { writes++; }, async close() {} };
    },
    createObserver: () => ({ async start() {}, async stop() {},
      getStatus: () => ({ state: 'observing', threadId: THREAD }) })
  });
  const f = fixture({ bridgeOptions: { reportBridge: value => {
    reports.push(value);
    throw Error(MARKER);
  } } });
  try {
    await window.start();
    f.client.notification = async notification => window.acceptBridge(notification.params);
    f.client.ping = async () => ({});
    await f.session.start();
    onClose();
    await window.close();
    const previousWrites = writes;
    await f.session.probeBridge();
    for (const name of TOOLS) await f.session.call(name, {});
    assert.equal(f.session.getBridge().state, 'responsive');
    assert.ok(reports.length >= 2);
    assert.equal(writes, previousWrites);
    assert.equal(opens, 1);
    assert.equal(window.acceptBridge(reports.at(-1)), false);
    assert.ok(reports.every(value => !JSON.stringify(value).includes(MARKER)));
  } finally { await f.session.close(); await window.close(); }
});

test("desktop session shares concurrent startup and returns isolated host bindings", async () => {
  const ready = deferred();
  const f = fixture({ connect: () => ready.promise });
  try {
    const first = f.session.start();
    const second = f.session.start();
    ready.resolve();
    const values = await Promise.all([first, second]);
    assert.deepEqual(values, [binding(THREAD), binding(THREAD)]);
    assert.deepEqual(await f.session.start(), binding(THREAD));
    assert.equal(f.calls.filter(([name]) => name === "clientFactory").length, 1);
    assert.equal(f.calls.filter(([name]) => name === "transportFactory").length, 1);
    assert.equal(f.calls.filter(([name]) => name === "connect").length, 1);
    assert.equal(f.calls.filter(([name]) => name === "listTools").length, 1);
    assert.deepEqual(f.calls.find(([name]) => name === "transportFactory")[1], { threadId: THREAD });
    assert.equal(f.calls.find(([name]) => name === "connect")[1], f.transport);
    values[0].threadId = OTHER_THREAD;
    const snapshot = f.session.getBinding();
    assert.deepEqual(snapshot, binding(THREAD));
    snapshot.controlLevel = MARKER;
    assert.deepEqual(f.session.getBinding(), binding(THREAD));
  } finally {
    await f.session.close();
  }
});

test("current desktop catalog query identifies seed contents and labels an unmarked legacy receipt", async t => {
  const f = fixture();
  t.after(() => f.session.close());
  for (const version of [undefined, "sha256:" + "bc".repeat(32)]) {
    f.client.callTool = async request => {
      assert.deepEqual(request, { name: "list_capabilities", arguments: { limit: 1 } });
      return { isError: false, structuredContent: { capabilities: [], ...(version && {seedCatalogVersion:version}) } };
    };
    assert.equal(await f.session.getSeedCatalogVersion(), version ?? "默认目录版本未知");
  }
  f.client.callTool = async () => f.response;
  await assert.rejects(f.session.getSeedCatalogVersion());
});

test("desktop session permits exactly six tools and preserves server validation and full MCP results", async () => {
  const f = fixture();
  try {
    for (const name of TOOLS) {
      const args = { unknownBusinessField: { value: MARKER }, capabilities: [] };
      const response = await f.session.call(name, args);
      assert.deepEqual(response, f.response);
      assert.deepEqual(f.calls.at(-1), ["callTool", {
        name,
        arguments: name === "compare_capabilities" ? { ...args, mode: "auto" } : args
      }]);
      assert.deepEqual(args, { unknownBusinessField: { value: MARKER }, capabilities: [] });
    }
    assert.equal(f.calls.filter(([name]) => name === "connect").length, 1);
  } finally {
    await f.session.close();
  }
});

test("desktop session refuses missing, extra and duplicate handshake tool names and cleans resources", async () => {
  for (const names of [
    TOOLS.slice(1),
    [...TOOLS, "unexpected_tool"],
    [...TOOLS.slice(0, -1), TOOLS[0]]
  ]) {
    const f = fixture({ names });
    await assert.rejects(f.session.start(), error => {
      assert.doesNotMatch(error.message, /unexpected_tool|PRIVATE/);
      return true;
    });
    await f.session.close();
    await f.session.close();
    assert.equal(f.calls.filter(([name]) => name === "client.close").length, 1);
    assert.ok(f.calls.some(([name]) => name === "transport.close" || name === "client.close"));
    assert.equal(f.calls.filter(([name]) => name === "callTool").length, 0);
  }
});

test("desktop session close immediately reclaims resources and prevents late handshake work", async () => {
  for (const fail of [false, true]) {
    const ready = deferred();
    const entered = deferred();
    const f = fixture({
      connect: () => { entered.resolve(); return ready.promise; }
    });
    const starting = f.session.start();
    const outcome = starting.then(
      () => ({ ok: true }),
      error => ({ ok: false, message: error.message })
    );
    await entered.promise;
    let closed = false;
    const closing = f.session.close().then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false, "resource cleanup is asynchronous");
    if (fail) ready.reject(Error(MARKER));
    else ready.resolve();
    const result = await outcome;
    await closing;
    await f.session.close();
    if (!result.ok) assert.doesNotMatch(result.message, /PRIVATE_SESSION_DIAGNOSTIC/);
    if (fail) assert.equal(result.ok, false);
    assert.equal(f.calls.filter(([name]) => name === "client.close").length, 1);
    assert.equal(f.calls.filter(([name]) => name === "listTools").length, 0);
    const before = f.calls.length;
    await assert.rejects(async () => f.session.call("list_capabilities", {}));
    assert.equal(f.calls.length, before);
  }
});

test("desktop session close interrupts a connect that cannot settle without resource closure", {
  timeout: 1000
}, async () => {
  const ready = deferred();
  const entered = deferred();
  const f = fixture({
    connect: () => { entered.resolve(); return ready.promise; }
  });
  const originalClose = f.client.close;
  f.client.close = async () => {
    await originalClose();
    ready.reject(Error(MARKER));
  };
  const starting = f.session.start();
  const outcome = assert.rejects(starting, error => {
    assert.doesNotMatch(error.message, /PRIVATE_SESSION_DIAGNOSTIC/);
    return true;
  });
  await entered.promise;
  const cleanup = await f.session.close();
  await outcome;
  assert.deepEqual(cleanup, { cleanupFailed: false });
  assert.equal(f.calls.filter(([name]) => name === "client.close").length, 1);
  assert.equal(f.calls.filter(([name]) => name === "transport.close").length, 1);
  assert.equal(f.calls.filter(([name]) => name === "listTools").length, 0);
  assert.equal(f.calls.filter(([name]) => name === "callTool").length, 0);
  await assert.rejects(f.session.start());
});

test("desktop sessions own separate clients and transport bindings across host threads", async () => {
  const first = fixture();
  const second = fixture({ threadId: OTHER_THREAD });
  try {
    await Promise.all([first.session.start(), second.session.start()]);
    assert.deepEqual(first.session.getBinding(), binding(THREAD));
    assert.deepEqual(second.session.getBinding(), binding(OTHER_THREAD));
    assert.notEqual(first.client, second.client);
    assert.notEqual(first.transport, second.transport);
    await first.session.close();
    await second.session.call("list_capabilities", {});
    assert.deepEqual(second.calls.find(([name]) => name === "transportFactory")[1], {
      threadId: OTHER_THREAD
    });
    assert.equal(second.calls.filter(([name]) => name === "client.close").length, 0);
  } finally {
    await Promise.all([first.session.close(), second.session.close()]);
  }
});
