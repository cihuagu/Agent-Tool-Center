import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(new URL("../package.json", import.meta.url));
const entry = fileURLToPath(new URL("../src/capability-mcp.mjs", import.meta.url));
const cwd = fileURLToPath(new URL("../", import.meta.url));
const toolNames = ["compare_capabilities", "list_capabilities", "refresh_capabilities",
  "report_capability_use", "report_task_status", "select_capability"];
const availability = ["ready", "unavailable", "not_checked"];
const readyFiles = {
  taskType: "file_read",
  candidates: [
    { capabilityId: "local_cli", availability: "ready" },
    { capabilityId: "remote_desktop_commander", availability: "ready" }
  ]
};

async function bounded(promise, milliseconds = 1500) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("MCP operation timed out")), milliseconds);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForExit(pid) {
  const deadline = Date.now() + 1200;
  while (alive(pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(alive(pid), false, "owned stdio server must exit");
}

async function stopOwned(pid, close) {
  try {
    await bounded(Promise.resolve().then(close), 700);
  } finally {
    if (alive(pid)) process.kill(pid, "SIGKILL");
    await waitForExit(pid);
  }
}

async function sdkSession(t, { args = [entry], env } = {}) {
  const { Client } = require("@modelcontextprotocol/sdk-v1/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk-v1/client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}), ...env },
    cwd,
    stderr: "pipe"
  });
  const client = new Client(
    { name: "capability-advisor-integration-test", version: "1.0.0" },
    { capabilities: {} }
  );
  let ownedPid;
  t.after(async () => {
    ownedPid ??= transport.pid;
    await stopOwned(ownedPid, () => client.close());
  });
  await bounded(client.connect(transport), 2000);
  ownedPid = transport.pid;
  assert.ok(Number.isInteger(ownedPid), "SDK transport exposes its owned child PID");
  return { client, transport, pid: ownedPid };
}

function resultData(result) {
  assert.notEqual(result.isError, true, "tool call must succeed");
  assert.ok(result.structuredContent, "successful calls provide structuredContent");
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.structuredContent.controlLevel, "advice_only");
  return result.structuredContent;
}

test('actual SDK custom show request is scoped, strict, and retains catalog/comparison without a seventh tool', async t => {
  const { client } = await sdkSession(t);
  const { ResultSchema } = require('@modelcontextprotocol/sdk-v1/types.js');
  resultData(await client.callTool({ name: 'refresh_capabilities', arguments: { capabilities: [externalCapability()] } }));
  const before = resultData(await client.callTool({ name: 'list_capabilities', arguments: {} }));
  const comparison = resultData(await client.callTool({ name: 'compare_capabilities', arguments: readyFiles }));
  const show = () => client.request({ method: 'atc/status-window/show', params: {} }, ResultSchema);
  assert.deepEqual(await show(), { shown: false }, 'no scoped owned window exists in this fixture');
  assert.deepEqual(await Promise.all([show(), show()]), [{ shown: false }, { shown: false }]);
  for (const params of [null, { target: 'other' }, { path: 'PRIVATE' }, { _meta: {} }]) {
    await assert.rejects(client.request({ method: 'atc/status-window/show', params }, ResultSchema, { timeout: 1000 }));
  }
  await assert.rejects(client.request({ method: 'atc/status-window/unknown', params: {} }, ResultSchema));
  await client.ping();
  assert.deepEqual(resultData(await client.callTool({ name: 'list_capabilities', arguments: {} })), before);
  const selected = resultData(await client.callTool({ name: 'select_capability', arguments: {
    comparisonId: comparison.comparisonId, candidateId: comparison.candidates[0].candidateId,
    reason: 'agent_auto'
  } }));
  assert.ok(selected.selection);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), toolNames);
});

async function call(client, name, args) {
  return resultData(await bounded(client.callTool({ name, arguments: args })));
}

test('review: actual SDK cancellation and timeout abort the server owned show operation', async t => {
  const scratch = await mkdtemp(path.join(cwd, '.cache', 'sdk-show-cancel-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const capture = path.join(scratch, 'events.jsonl');
  const windowUrl = new URL('../src/status-window.mjs', import.meta.url).href;
  const wrapper = `
    import { createStatusWindowSession as original } from ${JSON.stringify(windowUrl)};
    import { appendFileSync } from 'node:fs';
    const record = event => appendFileSync(${JSON.stringify(capture)}, JSON.stringify(event)+'\\n');
    export function createStatusWindowSession(options) {
      let count=0;
      const session=original({ ...options,
        preferenceDirectory:${JSON.stringify(path.join(scratch, 'preferences'))},
        statusRefreshIntervalMs:0,
        createObserver:()=>({async start(){},async stop(){},getStatus:()=>({})}),
        rendererFactory:({signal})=>new Promise(resolve=>{
          const id=++count; record({id,event:'factory'});
          signal?.addEventListener('abort',()=>record({id,event:'aborted'}),{once:true});
          setTimeout(()=>resolve({shown:Promise.resolve(true),
            write(){record({id,event:'write'});},
            async close(){record({id,event:'close'});}
          }),500);
        })
      });
      // SIMULATED hidden startup; explicit requests use the original session operation.
      return {...session,start:async()=>({shown:false})};
    }
  `;
  const loader = `export function resolve(specifier,context,next) {
    if(context.parentURL===${JSON.stringify(pathToFileURL(entry).href)} && specifier==='./status-window.mjs')
      return {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(wrapper))},shortCircuit:true};
    return next(specifier,context);
  }`;
  const preload = path.join(scratch, 'preload.mjs');
  await writeFile(preload, `import {register} from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(loader))},import.meta.url);`);
  const { client } = await sdkSession(t, { args: ['--import', pathToFileURL(preload).href, entry],
    env: { ATC_STATUS_WINDOW:'1', ATC_STATUS_THREAD_ID:'12345678-1234-1234-1234-000000000001' } });
  const { ResultSchema } = require('@modelcontextprotocol/sdk-v1/types.js');
  const events = async () => {
    try { return (await readFile(capture,'utf8')).trim().split('\n').map(JSON.parse); }
    catch (error) { if(error.code==='ENOENT') return []; throw error; }
  };
  const waitFor = async predicate => {
    const deadline=Date.now()+1800;
    while(!predicate(await events())) {
      assert.ok(Date.now()<deadline, 'server must acknowledge cancellation and reap its late renderer');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  };
  for (const [index, mode] of ['cancel','timeout'].entries()) {
    const id=index+1, abort=new AbortController();
    const request=client.request({method:'atc/status-window/show',params:{}},ResultSchema,
      {signal:abort.signal,timeout:mode==='timeout'?200:1500});
    const rejected=assert.rejects(request);
    await waitFor(rows=>rows.some(row=>row.id===id && row.event==='factory'));
    if(mode==='cancel') abort.abort();
    await rejected;
    await waitFor(rows=>rows.some(row=>row.id===id && row.event==='aborted'));
    await waitFor(rows=>rows.some(row=>row.id===id && row.event==='close'));
    assert.equal((await events()).some(row=>row.id===id && row.event==='write'),false);
    await client.ping();
    resultData(await client.callTool({name:'list_capabilities',arguments:{}}));
  }
});

test('optional bridge notifications preserve six-tool protocol and never echo raw metadata', async t => {
  const raw = rawSession(t);
  await raw.initialize();
  const before = (await raw.request('tools/list', {})).result;
  const at = new Date().toISOString();
  const report = { threadId: randomUUID(), instanceId: randomUUID(), sequence: 1,
    startedAt: at, sentAt: at, state: 'responsive', lastConfirmedAt: at,
    referenceState: 'unverified', lastReferenceAt: null };
  for (const params of [report, { ...report, raw: 'UNTRUSTED_CAPABILITY_PAYLOAD' },
    { ...report, threadId: report.threadId + '\n' }, { ...report, sequence: 0 }]) {
    raw.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/atc/bridge', params }) + '\n');
  }
  assert.deepEqual((await raw.request('tools/list', {})).result, before);
  assert.deepEqual(before.tools.map(tool => tool.name).sort(), toolNames);
  resultData((await raw.request('tools/call', { name: 'list_capabilities', arguments: {} })).result);
  raw.child.stdin.end();
  assert.equal((await bounded(raw.exited)).code, 0);
  raw.assertProtocolOnly();
});

test("SDK bridge notification reaches the original single-window projection", { timeout: 10000 }, async t => {
  const cache = path.join(cwd, ".cache");
  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(path.join(cache, "sdk-bridge-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const capture = path.join(scratch, "projected.json");
  const currentCapture = path.join(scratch, 'current.json');
  const preload = path.join(scratch, "inject-window.mjs");
  const windowUrl = new URL("../src/status-window.mjs", import.meta.url).href;
  // Redirect only the entry's optional window import. The fallback, SDK and
  // original window/projection stay unmodified; no native UI or Codex reads.
  const wrapper = `
    import { createStatusWindow as original, createStatusWindowSession as originalSession } from ${JSON.stringify(windowUrl)};
    import { writeFileSync } from 'node:fs';
    let simulatedCloses = 0;
    function settings(options) {
      return { ...options, statusRefreshIntervalMs: 0,
        preferenceDirectory: ${JSON.stringify(path.join(scratch, 'preferences'))},
        rendererFactory: async ({ onUserClose }) => ({
          shown: Promise.resolve(true), // SIMULATED actual-display ACK; no native UI or host reads.
          write(snapshot) {
            // Capture only the original projection's safe bridge metadata.
            writeFileSync(${JSON.stringify(capture)}, JSON.stringify(snapshot.bridge ?? null));
            writeFileSync(${JSON.stringify(currentCapture)}, JSON.stringify(snapshot.current ?? null));
            if ((snapshot.current?.state === 'running' && simulatedCloses === 0) ||
                (snapshot.current?.state === 'waiting' && simulatedCloses === 1)) {
              simulatedCloses++; queueMicrotask(onUserClose); // SIMULATED user-close pipe delivery.
            }
          },
          close() {}
        }),
        createObserver: () => ({
          async start() {}, async stop() {},
          getStatus: () => ({ state: 'unconnected' })
        })
      };
    }
    export function createStatusWindow(options) { return original(settings(options)); }
    export function createStatusWindowSession(options) { return originalSession(settings(options)); }
  `;
  const loader = `
    export function resolve(specifier, context, nextResolve) {
      if (context.parentURL === ${JSON.stringify(pathToFileURL(entry).href)} &&
          specifier === './status-window.mjs') {
        return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(wrapper)}`)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `;
  await writeFile(preload, `
    import { register } from 'node:module';
    register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)}, import.meta.url);
  `);
  const threadId = randomUUID(); // Synthetic test scope, never a real chat binding.
  const { client, transport } = await sdkSession(t, {
    args: ["--import", pathToFileURL(preload).href, entry],
    env: { ATC_STATUS_WINDOW: "1", ATC_STATUS_THREAD_ID: threadId }
  });
  let stderr = "";
  transport.stderr.setEncoding("utf8");
  transport.stderr.on("data", chunk => { stderr += chunk; });
  const marker = "UNTRUSTED_CAPABILITY_PAYLOAD";
  const projected = async () => JSON.parse(await readFile(capture, "utf8"));
  async function barrier() {
    // SDK queues notification handlers before the following request handler;
    // synchronous renderer capture is complete before this real response.
    const listed = await bounded(client.listTools());
    assert.deepEqual(listed.tools.map(tool => tool.name).sort(), toolNames);
    for (const tool of listed.tools) assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(!JSON.stringify(listed).includes(marker));
  }
  // Scoped startup now performs serialized preference I/O before rendering.
  for (let i = 0; i < 100; i++) {
    try { await readFile(capture); break; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  await barrier();
  assert.equal(await projected(), null);
  const at = new Date().toISOString();
  const report = { threadId, instanceId: randomUUID(), sequence: 1,
    startedAt: at, sentAt: at, state: "responsive", lastConfirmedAt: at,
    referenceState: "unverified", lastReferenceAt: null };
  async function rejectMessages(expected) {
    // Use a state-changing, higher sequence report so rejection after delivery
    // cannot pass merely because the projection deduplicated the input.
    const params = { ...report, sequence: 2, state: "ended" };
    const envelope = { jsonrpc: "2.0", method: "notifications/atc/bridge", params };
    for (const message of [
      { ...envelope, extra: marker },
      ...["1.0", "", null, 2].map(jsonrpc => ({ ...envelope, jsonrpc })),
      { method: envelope.method, params },
      { ...envelope, method: "notifications/atc/other" },
      ...[
        { ...params, raw: marker }, { ...params, threadId: threadId + "\n" },
        { ...params, threadId: randomUUID() }, { ...params, sequence: 0 },
        { ...params, state: marker }, null, [],
        { ...params, raw: marker.repeat(1024) }
      ].map(params => ({ ...envelope, params }))
    ]) {
      // Real SDK transport serializes adversarial envelopes too; server-side
      // SDK validation and the actual fallback/projection must reject them.
      await transport.send(message);
      await barrier();
      assert.deepEqual(await projected(), expected, "rejected notification must not change projection");
    }
  }
  try {
    await rejectMessages(null);
    await client.notification({ method: "notifications/atc/bridge", params: report });
    await barrier();
    const received = await projected();
    assert.equal(received?.state ?? "unknown", "responsive",
      "genuine SDK notification must update the original single-window projection");
    assert.deepEqual(received, { state: "responsive", lastConfirmedAt: at,
      referenceState: "unverified", lastReferenceAt: null });
    await rejectMessages(received);
    await call(client, "list_capabilities", {});
    const { ResultSchema } = require('@modelcontextprotocol/sdk-v1/types.js');
    const compared = await call(client, 'compare_capabilities', readyFiles);
    const chosen = selectionOf(compared);
    await call(client, 'report_task_status', { selectionId: chosen.selectionId, state: 'running', reason: 'none' });
    const pref = path.join(scratch, 'preferences', `${threadId}.json`);
    for (let i = 0; i < 100 && !JSON.parse(await readFile(pref)).hidden; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(JSON.parse(await readFile(pref)).hidden, true, 'SIMULATED user-close is persisted by actual server');
    const hiddenBytes = await readFile(pref, 'utf8');
    for (const params of [{ target: randomUUID() }, { path: marker }, { _meta: {} }]) {
      await assert.rejects(client.request({ method: 'atc/status-window/show', params }, ResultSchema));
      assert.equal(await readFile(pref, 'utf8'), hiddenBytes, 'invalid custom requests have no preference effect');
    }
    const retainedCatalog = await call(client, 'list_capabilities', {});
    await client.ping();
    assert.deepEqual(await client.request({ method: 'atc/status-window/show', params: {} }, ResultSchema),
      { shown: true }, 'SIMULATED renderer ACK survives the actual scoped SDK/server request path');
    assert.deepEqual(await projected(), received, 'explicit show retains the existing projection');
    assert.equal(JSON.parse(await readFile(currentCapture)).selectionId, chosen.selectionId);
    assert.equal(JSON.parse(await readFile(currentCapture)).state, 'running');
    assert.deepEqual(await call(client, 'list_capabilities', {}), retainedCatalog);
    await call(client, 'report_task_status', { selectionId: chosen.selectionId, state: 'waiting', reason: 'awaiting_tool' });
    for (let i = 0; i < 100 && !JSON.parse(await readFile(pref)).hidden; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(JSON.parse(await readFile(pref)).hidden, true);
    await client.close();
    await rm(capture); await rm(currentCapture);
    const second = await sdkSession(t, {
      args: ['--import', pathToFileURL(preload).href, entry],
      env: { ATC_STATUS_WINDOW: '1', ATC_STATUS_THREAD_ID: threadId }
    });
    try {
      await second.client.ping();
      await call(second.client, 'list_capabilities', {});
      assert.equal(JSON.parse(await readFile(pref)).hidden, true);
      await assert.rejects(readFile(capture), { code: 'ENOENT' }, 'same-chat reconnect must not render automatically');
      assert.deepEqual(await second.client.request({ method: 'atc/status-window/show', params: {} }, ResultSchema),
        { shown: true });
    } finally { await second.client.close(); }
  } finally {
    await client.close();
    assert.equal(stderr, "", "notification metadata must not leak to stderr");
    assert.ok(!(await readFile(capture, "utf8")).includes(marker));
  }
});

function candidate(comparison, capabilityId) {
  const found = comparison.candidates.find(item => item.capabilityId === capabilityId);
  assert.ok(found, `comparison contains ${capabilityId}`);
  assert.equal(typeof found.candidateId, "string");
  assert.ok(found.candidateId.length > 0);
  return found;
}

function selectionOf(data) {
  const selection = data.selection ?? data;
  assert.equal(typeof selection.selectionId, "string");
  assert.ok(selection.selectionId.length > 0);
  return selection;
}

async function rejected(client, name, args) {
  let response;
  let protocolRejection = false;
  try {
    response = await bounded(client.callTool({ name, arguments: args }));
  } catch (error) {
    assert.ok(
      [-32602, -32601].includes(error.code),
      "only deliberate invalid-params or unknown-method MCP errors are accepted"
    );
    protocolRejection = true;
  }
  if (!protocolRejection) {
    assert.equal(response.isError, true, "invalid calls must be rejected");
  }
  const listed = await bounded(client.listTools());
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), toolNames,
    "the same connection remains usable after rejection");
}

function rawSession(t) {
  const child = spawn(process.execPath, [entry], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const pid = child.pid;
  const lines = [];
  const invalidLines = [];
  const pending = new Map();
  let remainder = "";
  let sequence = 0;
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    remainder += chunk;
    let newline;
    while ((newline = remainder.indexOf("\n")) !== -1) {
      const line = remainder.slice(0, newline).replace(/\r$/, "");
      remainder = remainder.slice(newline + 1);
      try {
        const message = JSON.parse(line);
        assert.equal(message.jsonrpc, "2.0");
        assert.ok(
          typeof message.method === "string" ||
          (Object.hasOwn(message, "id") &&
            (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")))
        );
        lines.push(message);
        const request = pending.get(message.id);
        if (request) {
          pending.delete(message.id);
          request.resolve(message);
        }
      } catch {
        invalidLines.push(line);
      }
    }
  });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      for (const request of pending.values()) {
        request.reject(new Error("stdio server exited before responding"));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });
  // Keep a spawn failure observed even when initialization fails first.
  void exited.catch(() => {});
  t.after(() => stopOwned(pid, async () => {
    child.stdin.end();
    await exited;
  }));
  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  async function request(method, params) {
    const id = ++sequence;
    const response = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    send({ jsonrpc: "2.0", id, method, params });
    try {
      return await bounded(response);
    } finally {
      pending.delete(id);
    }
  }
  return {
    child, pid, exited, request,
    async initialize() {
      const response = await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "raw-capability-test", version: "1.0.0" }
      });
      assert.ok(response.result, "raw initialize succeeds");
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    assertProtocolOnly() {
      assert.deepEqual(invalidLines, [], "every stdout line must be a JSON-RPC message");
      assert.equal(remainder, "", "stdout must not contain trailing non-protocol output");
      assert.ok(lines.length >= 3, "initialize, list and call produced protocol responses");
      assert.doesNotMatch(stderr, /UNTRUSTED_CAPABILITY_PAYLOAD/);
    }
  };
}

test("official SDK lists exactly six strict tools and completes compare, replace, status and report", { timeout: 10000 }, async t => {
  const { client, pid } = await sdkSession(t);
  const { tools } = await bounded(client.listTools());
  assert.deepEqual(tools.map(tool => tool.name).sort(), toolNames);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: tool.name === "list_capabilities",
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: ["list_capabilities", "refresh_capabilities", "report_capability_use",
        "report_task_status"].includes(tool.name)
    });
  }
  const schema = tools.find(tool => tool.name === "compare_capabilities").inputSchema;
  assert.deepEqual([...schema.required].sort(), ["candidates", "taskType"]);
  for (const identifier of [
    schema.properties.taskType,
    schema.properties.candidates.items.properties.capabilityId
  ]) {
    assert.equal(identifier.type, "string");
    assert.equal(identifier.enum, undefined);
    assert.equal(identifier.pattern, "^[a-z][a-z0-9_]{1,63}$");
  }
  assert.equal(schema.properties.candidates.minItems, 1);
  assert.equal(schema.properties.candidates.maxItems, 4);
  assert.equal(schema.properties.candidates.items.additionalProperties, false);
  assert.deepEqual([...schema.properties.candidates.items.properties.availability.enum].sort(),
    [...availability].sort());
  const refreshSchema = tools.find(tool => tool.name === "refresh_capabilities").inputSchema;
  assert.deepEqual(refreshSchema.required, ["capabilities"]);
  assert.equal(refreshSchema.properties.capabilities.maxItems, 256);
  assert.equal(refreshSchema.properties.capabilities.items.additionalProperties, false);
  assert.equal(refreshSchema.properties.capabilities.items.properties.execution.additionalProperties, false);
  const listSchema = tools.find(tool => tool.name === "list_capabilities").inputSchema;
  assert.equal(listSchema.properties.offset.maximum, 256);
  assert.equal(listSchema.properties.limit.maximum, 50);

  const comparison = await call(client, "compare_capabilities", readyFiles);
  assert.equal(typeof comparison.comparisonId, "string");
  assert.ok(comparison.comparisonId.length > 0);
  assert.equal(comparison.candidates.length, 2);
  const local = candidate(comparison, "local_cli");
  const remote = candidate(comparison, "remote_desktop_commander");
  assert.notEqual(local.candidateId, remote.candidateId);
  assert.equal(comparison.recommendedCandidateId, local.candidateId);
  const original = selectionOf(comparison);
  assert.equal(original.candidateId, local.candidateId);

  const selected = selectionOf(await call(client, "select_capability", {
    comparisonId: comparison.comparisonId,
    candidateId: remote.candidateId,
    reason: "user_requested"
  }));
  assert.notEqual(selected.selectionId, original.selectionId);
  assert.equal(selected.candidateId, remote.candidateId);
  assert.equal(selected.reason, "user_requested");
  const statusSchema = tools.find(tool => tool.name === "report_task_status").inputSchema;
  assert.deepEqual([...statusSchema.required].sort(), ["reason", "selectionId", "state"]);
  assert.deepEqual(Object.keys(statusSchema.properties).sort(),
    ["reason", "selectionId", "state", "taskLabel"]);
  const statusArgs = {
    selectionId: selected.selectionId,
    state: "running",
    reason: "none",
    taskLabel: "读取项目文件",
  };
  await rejected(client, "report_task_status", { ...statusArgs, verified: true });
  const statusData = await call(client, "report_task_status", statusArgs);
  const taskStatus = statusData.taskStatus;
  assert.deepEqual(Object.keys(statusData).sort(), ["controlLevel", "taskStatus"]);
  assert.deepEqual(Object.keys(taskStatus).sort(), [
    "capabilityId", "catalogRevision", "comparisonId", "reason", "recordedAt",
    "selectionId", "state", "statusId", "taskLabel", "verification",
  ]);
  assert.match(taskStatus.statusId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(taskStatus.selectionId, selected.selectionId);
  assert.equal(taskStatus.comparisonId, comparison.comparisonId);
  assert.equal(taskStatus.catalogRevision, comparison.catalogRevision);
  assert.equal(taskStatus.capabilityId, "remote_desktop_commander");
  assert.equal(taskStatus.state, "running");
  assert.equal(taskStatus.reason, "none");
  assert.equal(taskStatus.taskLabel, statusArgs.taskLabel);
  assert.equal(taskStatus.verification, "agent_reported");
  assert.equal(new Date(taskStatus.recordedAt).toISOString(), taskStatus.recordedAt);
  assert.deepEqual(await call(client, "report_task_status", statusArgs), statusData);
  const reportArgs = {
    selectionId: selected.selectionId,
    actualCapabilityId: "remote_desktop_commander",
    outcome: "succeeded",
    evidenceCallId: randomUUID()
  };
  const reported = await call(client, "report_capability_use", reportArgs);
  const report = reported.report ?? reported;
  assert.equal(report.selectionId, selected.selectionId);
  assert.equal(report.actualCapabilityId, "remote_desktop_commander");
  assert.equal(report.outcome, "succeeded");
  assert.equal(report.evidenceCallId, reportArgs.evidenceCallId);
  assert.equal(report.quality, "not_assessed");
  assert.equal(report.verification, "agent_reported");
  assert.deepEqual(await call(client, "report_capability_use", reportArgs), reported);
  const feedbackArgs = { selectionId: report.selectionId,
    feedback: { reportId: report.reportId, verdict: "does_not_meet", artifactSha256: "ab".repeat(32) } };
  const feedbackReceipt = await call(client, "report_capability_use", feedbackArgs);
  assert.deepEqual(feedbackReceipt.report, report);
  assert.equal(feedbackReceipt.feedback.verification, "agent_reported_user_feedback");
  assert.deepEqual(await call(client, "report_capability_use", feedbackArgs), feedbackReceipt);
  assert.deepEqual(await call(client, "report_capability_use", reportArgs), reported);
  await rejected(client, "report_capability_use", { ...reportArgs, outcome: "failed" });
  await client.close();
  await waitForExit(pid);
});

test("raw call envelopes reject unknown fields and forged verification without echoing input", { timeout: 10000 }, async t => {
  const raw = rawSession(t);
  await raw.initialize();
  assert.ok((await raw.request("tools/list", {})).result);
  const marker = "UNTRUSTED_CAPABILITY_PAYLOAD";
  const invalid = [
    { name: "list_capabilities", arguments: { verified: marker } },
    { name: "list_capabilities", arguments: {}, task: { ttl: 60000 } },
    { name: "list_capabilities", arguments: {}, verified: marker },
    { name: "refresh_capabilities", arguments: { capabilities: [], description: marker } },
    { name: "refresh_capabilities", arguments: { capabilities: [], verified: marker } },
    { name: "refresh_capabilities", arguments: { capabilities: [] }, task: { ttl: 60000 } },
    { name: "refresh_capabilities", arguments: { capabilities: [] }, verified: marker },
    { name: "refresh_capabilities", arguments: { capabilities: [{
      ...externalCapability(), verified: marker
    }] } },
    { name: marker, arguments: {} },
    { name: "compare_capabilities", arguments: { ...readyFiles, description: marker } },
    { name: "compare_capabilities", arguments: { ...readyFiles, verified: marker } },
    { name: "compare_capabilities", arguments: readyFiles, verified: marker },
    { name: "compare_capabilities", arguments: readyFiles, _meta: marker },
    { name: "compare_capabilities", arguments: {
      taskType: "file_read",
      candidates: [{ capabilityId: marker, availability: "ready" }]
    } },
    { name: "compare_capabilities", arguments: {
      taskType: "file_read",
      candidates: [readyFiles.candidates[0], readyFiles.candidates[0]]
    } },
    { name: "compare_capabilities", arguments: {
      taskType: "file_read",
      candidates: []
    } },
    { name: "compare_capabilities", arguments: {
      taskType: "file_read",
      candidates: [{ capabilityId: "local_cli", availability: "verified" }]
    } }
  ];
  for (const params of invalid) {
    const response = await raw.request("tools/call", params);
    assert.ok(response.error || response.result?.isError === true, "raw invalid params are rejected");
    assert.ok(!JSON.stringify(response).includes(marker), "rejected input is never echoed");
    const unchanged = resultData((await raw.request("tools/call", {
      name: "list_capabilities", arguments: {}
    })).result);
    assert.equal(unchanged.catalogRevision, 1);
    assert.equal(unchanged.total, 4);
  }
  const comparison = resultData((await raw.request("tools/call", {
    name: "compare_capabilities",
    arguments: readyFiles,
    _meta: { verified: true, userConfirmed: true, grant: true }
  })).result);
  const selectArgs = {
    comparisonId: comparison.comparisonId,
    candidateId: candidate(comparison, "remote_desktop_commander").candidateId,
    reason: "user_requested"
  };
  let fixedRejection;
  for (const params of [
    ...[{ verified: true }, { userConfirmed: true }, { description: marker }].map(extra => ({
      name: "select_capability",
      arguments: { ...selectArgs, ...extra }
    })),
    { name: "select_capability", arguments: selectArgs, task: { ttl: 60000 } },
    { name: "select_capability", arguments: selectArgs, verified: marker }
  ]) {
    const response = await raw.request("tools/call", params);
    assert.equal(response.result?.isError, true, "unsupported fields return a tool rejection");
    assert.equal(response.result.structuredContent?.controlLevel, "advice_only");
    assert.ok(!JSON.stringify(response).includes(marker), "rejected input is never echoed");
    fixedRejection ??= response.result;
    assert.deepEqual(response.result, fixedRejection, "unsupported fields use a fixed rejection");
  }
  const selected = selectionOf(resultData((await raw.request("tools/call", {
    name: "select_capability",
    arguments: selectArgs
  })).result));
  assert.equal(selected.comparisonId, comparison.comparisonId);
  assert.equal(selected.candidateId, selectArgs.candidateId);
  assert.equal(selected.capabilityId, "remote_desktop_commander");
  assert.equal(selected.selectionSource, "agent_reported_user_request");
  assert.notEqual(selected.selectionId, selectionOf(comparison).selectionId);
  const reportArgs = {
    selectionId: selectionOf(comparison).selectionId,
    actualCapabilityId: "local_cli",
    outcome: "succeeded"
  };
  for (const field of ["verified", "userConfirmed"]) {
    const response = await raw.request("tools/call", {
      name: "report_capability_use",
      arguments: { ...reportArgs, [field]: marker }
    });
    assert.ok(response.error || response.result?.isError === true);
    assert.ok(!JSON.stringify(response).includes(marker));
  }
  const data = resultData((await raw.request("tools/call", {
    name: "report_capability_use",
    arguments: reportArgs,
    _meta: { verified: true, userConfirmed: true, grant: true }
  })).result);
  assert.equal((data.report ?? data).verification, "agent_reported");
  raw.child.stdin.end();
  assert.equal((await bounded(raw.exited)).code, 0);
  raw.assertProtocolOnly();
});

test("independent SDK stdio sessions reject foreign comparison, candidate and selection IDs", { timeout: 10000 }, async t => {
  const first = await sdkSession(t);
  const second = await sdkSession(t);
  assert.notEqual(first.pid, second.pid);
  const a = await call(first.client, "compare_capabilities", readyFiles);
  const b = await call(second.client, "compare_capabilities", readyFiles);
  assert.notEqual(a.comparisonId, b.comparisonId);
  await rejected(second.client, "select_capability", {
    comparisonId: a.comparisonId,
    candidateId: candidate(a, "local_cli").candidateId,
    reason: "agent_auto"
  });
  await rejected(second.client, "select_capability", {
    comparisonId: b.comparisonId,
    candidateId: candidate(a, "local_cli").candidateId,
    reason: "agent_auto"
  });
  await rejected(second.client, "report_capability_use", {
    selectionId: selectionOf(a).selectionId,
    actualCapabilityId: "local_cli",
    outcome: "succeeded"
  });
  await rejected(second.client, "select_capability", {
    comparisonId: randomUUID(),
    candidateId: randomUUID(),
    reason: "user_requested"
  });
  await rejected(second.client, "report_capability_use", {
    selectionId: randomUUID(),
    actualCapabilityId: null,
    outcome: "not_run"
  });
  const valid = await call(first.client, "report_capability_use", {
    selectionId: selectionOf(a).selectionId,
    actualCapabilityId: null,
    outcome: "not_run"
  });
  assert.equal((valid.report ?? valid).verification, "agent_reported");
});

test("file readiness cannot establish GUI availability and unavailable candidates cannot be selected", { timeout: 10000 }, async t => {
  const { client } = await sdkSession(t);
  await call(client, "compare_capabilities", {
    taskType: "file_read",
    candidates: [{ capabilityId: "remote_desktop_commander", availability: "ready" }]
  });
  const gui = await call(client, "compare_capabilities", {
    taskType: "desktop_ui",
    candidates: [
      { capabilityId: "remote_desktop_commander", availability: "ready" },
      { capabilityId: "computer_use", availability: "not_checked" },
      { capabilityId: "agent_desktop", availability: "unavailable" }
    ]
  });
  assert.equal(gui.status, "needs_check");
  assert.ok(gui.recommendedCandidateId == null);
  assert.ok(gui.selection == null);
  for (const item of gui.candidates) {
    await rejected(client, "select_capability", {
      comparisonId: gui.comparisonId,
      candidateId: item.candidateId,
      reason: "user_requested"
    });
  }
  const readyGui = await call(client, "compare_capabilities", {
    taskType: "desktop_ui",
    candidates: [
      { capabilityId: "agent_desktop", availability: "ready" },
      { capabilityId: "computer_use", availability: "ready" }
    ]
  });
  assert.equal(readyGui.recommendedCandidateId,
    candidate(readyGui, "computer_use").candidateId);
});

test("SDK initialization and calls finish on stdin EOF with strictly protocol stdout", { timeout: 10000 }, async t => {
  const raw = rawSession(t);
  await raw.initialize();
  const listed = await raw.request("tools/list", {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), toolNames);
  resultData((await raw.request("tools/call", {
    name: "compare_capabilities",
    arguments: readyFiles
  })).result);
  raw.child.stdin.end();
  assert.equal((await bounded(raw.exited)).code, 0);
  await waitForExit(raw.pid);
  raw.assertProtocolOnly();
});

test("an initialized owned stdio child exits when signalled", { timeout: 10000 }, async t => {
  const raw = rawSession(t);
  await raw.initialize();
  assert.ok(alive(raw.pid));
  assert.equal(raw.child.kill("SIGTERM"), true);
  await bounded(raw.exited);
  await waitForExit(raw.pid);
});

function externalCapability(capabilityId = "sdk_plugin", extra = {}) {
  return {
    capabilityId, name: "SDK 示例插件", kind: "plugin", sourceId: "Sdk:plugin",
    taskTypes: ["sdk_new_task"], availability: "ready",
    execution: { type: "host_tool", id: "Sdk:read" }, ...extra
  };
}

test("official SDK refreshes new IDs and tasks, binds skills, and preserves old reports after refresh", { timeout: 10000 }, async t => {
  const { client } = await sdkSession(t);
  const initial = await call(client, "list_capabilities", {});
  assert.equal(initial.catalogRevision, 1);
  assert.equal(initial.total, 4);
  const entries = [
    externalCapability(),
    externalCapability("sdk_guide", {
      kind: "skill", availability: "not_checked", execution: { type: "instruction_only" }
    }),
    externalCapability("sdk_skill", {
      kind: "skill", execution: { type: "local_cli", id: "Sdk:skill" }
    })
  ];
  const refreshed = await call(client, "refresh_capabilities", { capabilities: entries });
  assert.equal(refreshed.catalogRevision, 2);
  assert.equal(refreshed.changed, true);
  assert.equal(refreshed.verification, "agent_reported");
  const page = await call(client, "list_capabilities", { limit: 3 });
  const rest = await call(client, "list_capabilities", { offset: page.nextOffset, limit: 50 });
  const members = [...page.capabilities, ...rest.capabilities];
  assert.equal(members.length, 7);
  assert.equal(new Set(members.map(item => item.capabilityId)).size, 7);
  assert.equal(rest.nextOffset, null);
  for (const entry of entries) {
    const listed = members.find(item => item.capabilityId === entry.capabilityId);
    assert.ok(listed);
    assert.equal(listed.catalogSource, "agent_reported");
    assert.equal(listed.bindingSource, "agent_reported");
    assert.equal(listed.availabilitySource, "agent_reported");
    assert.deepEqual(listed.execution, entry.execution);
  }
  const comparison = await call(client, "compare_capabilities", {
    taskType: "sdk_new_task",
    candidates: [{ capabilityId: "sdk_plugin", availability: "ready" }]
  });
  assert.equal(selectionOf(comparison).capabilityId, "sdk_plugin");
  assert.equal(comparison.catalogRevision, 2);
  const selected = selectionOf(await call(client, "select_capability", {
    comparisonId: comparison.comparisonId,
    candidateId: candidate(comparison, "sdk_plugin").candidateId,
    reason: "user_requested"
  }));
  const guide = await call(client, "compare_capabilities", {
    taskType: "sdk_new_task",
    candidates: [{ capabilityId: "sdk_guide", availability: "not_checked" }]
  });
  assert.equal(guide.status, "needs_check");
  assert.equal(guide.selection, null);
  await rejected(client, "compare_capabilities", {
    taskType: "sdk_new_task",
    candidates: [{ capabilityId: "sdk_guide", availability: "ready" }]
  });
  const skill = await call(client, "compare_capabilities", {
    taskType: "sdk_new_task",
    candidates: [{ capabilityId: "sdk_skill", availability: "ready" }]
  });
  await rejected(client, "report_capability_use", {
    selectionId: selectionOf(skill).selectionId, actualCapabilityId: "sdk_guide", outcome: "succeeded"
  });
  const skillReport = await call(client, "report_capability_use", {
    selectionId: selectionOf(skill).selectionId, actualCapabilityId: "sdk_skill", outcome: "succeeded"
  });
  assert.equal(skillReport.report.verification, "agent_reported");
  await call(client, "refresh_capabilities", { capabilities: [] });
  const stale = await bounded(client.callTool({
    name: "select_capability",
    arguments: {
      comparisonId: comparison.comparisonId,
      candidateId: candidate(comparison, "sdk_plugin").candidateId,
      reason: "user_requested"
    }
  }));
  assert.equal(stale.isError, true);
  assert.equal(stale.structuredContent.status, 409);
  const reportArgs = {
    selectionId: selected.selectionId, actualCapabilityId: "sdk_plugin", outcome: "succeeded"
  };
  const reported = await call(client, "report_capability_use", reportArgs);
  assert.equal(reported.report.catalogRevision, 2);
  assert.equal(reported.report.matchesSelection, true);
  assert.deepEqual(await call(client, "report_capability_use", reportArgs), reported);
});

test("official SDK catalogs are isolated between real stdio processes", { timeout: 10000 }, async t => {
  const first = await sdkSession(t);
  const second = await sdkSession(t);
  await call(first.client, "refresh_capabilities", { capabilities: [externalCapability()] });
  assert.equal((await call(first.client, "list_capabilities", {})).total, 5);
  const untouched = await call(second.client, "list_capabilities", {});
  assert.equal(untouched.total, 4);
  assert.equal(untouched.catalogRevision, 1);
  await rejected(second.client, "compare_capabilities", {
    taskType: "sdk_new_task",
    candidates: [{ capabilityId: "sdk_plugin", availability: "ready" }]
  });
  await call(second.client, "refresh_capabilities", {
    capabilities: [externalCapability("second_plugin")]
  });
  const retained = await call(first.client, "list_capabilities", {});
  assert.ok(retained.capabilities.some(item => item.capabilityId === "sdk_plugin"));
  assert.equal(retained.capabilities.some(item => item.capabilityId === "second_plugin"), false);
});

test("unresolvable SDK exits with fixed stderr and creates no installation", { timeout: 10000 }, async t => {
  const cache = path.resolve(cwd, ".cache");
  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(path.join(cache, "oss-sdk-missing-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(scratch)), cache);
    assert.ok(path.basename(scratch).startsWith("oss-sdk-missing-"));
    await rm(scratch, { recursive: true, force: true });
  });
  const source = path.join(scratch, "src");
  await mkdir(source);
  const unavailable = path.join(scratch, "node_modules", "@modelcontextprotocol", "sdk-v1");
  await mkdir(unavailable, { recursive: true });
  await writeFile(path.join(unavailable, "package.json"), '{"exports":{}}');
  await Promise.all([
    copyFile(entry, path.join(source, "capability-mcp.mjs")),
    copyFile(path.join(cwd, "src", "capability-transport.mjs"), path.join(source, "capability-transport.mjs")),
    copyFile(path.join(cwd, "src", "capability-advisor.mjs"),
      path.join(source, "capability-advisor.mjs")),
    copyFile(path.join(cwd, "src", "capabilities.json"),
      path.join(source, "capabilities.json"))
  ]);
  const child = spawnSync(process.execPath, [path.join(source, "capability-mcp.mjs")], {
    cwd: scratch,
    env: { ...process.env, NODE_PATH: "" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 2000
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr,
    "项目内官方 MCP SDK 缺失；未自动安装，请查阅聊天内能力选择助手文档。\n");
  assert.deepEqual((await readdir(scratch)).sort(), ["node_modules", "src"], "no installer files were created");
  assert.deepEqual(await readdir(unavailable), ["package.json"], "unavailable fixture was not installed over");
  assert.deepEqual((await readdir(source)).sort(),
    ["capabilities.json", "capability-advisor.mjs", "capability-mcp.mjs", "capability-transport.mjs"]);
});

for (const staleCache of [false, true]) test(`isolated project uses root SDK ${staleCache ? "with an unresolvable old cache" : "without an SDK cache"}`, { timeout: 10000 }, async t => {
  const scratch = await mkdtemp(path.join(cwd, ".cache", "oss-sdk-root-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const source = path.join(scratch, "src");
  const stale = path.join(scratch, ".cache", "mcphub-eval", "node_modules", "@modelcontextprotocol", "sdk-v1");
  await mkdir(source);
  if (staleCache) {
    await mkdir(stale, { recursive: true });
    await writeFile(path.join(stale, "package.json"), '{"exports":{}}');
  }
  await symlink(path.join(cwd, "node_modules"), path.join(scratch, "node_modules"), "junction");
  await Promise.all([
    copyFile(entry, path.join(source, "capability-mcp.mjs")),
    copyFile(path.join(cwd, "src", "capability-transport.mjs"), path.join(source, "capability-transport.mjs")),
    copyFile(path.join(cwd, "src", "capability-advisor.mjs"), path.join(source, "capability-advisor.mjs")),
    copyFile(path.join(cwd, "src", "capabilities.json"), path.join(source, "capabilities.json")),
    copyFile(path.join(cwd, "package.json"), path.join(scratch, "package.json"))
  ]);
  const child = spawnSync(process.execPath, [path.join(source, "capability-mcp.mjs")], {
    cwd: scratch, env: { ...process.env, NODE_PATH: "" }, encoding: "utf8", windowsHide: true,
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" }
    } }) + "\n", timeout: 5000
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  assert.equal(JSON.parse(child.stdout).id, 1);
});

test("official SDK supports agent_method Skills without converting their identity or provenance", { timeout: 10000 }, async t => {
  const { client } = await sdkSession(t);
  const skill = externalCapability("sdk_method_skill", {
    kind: "skill", taskTypes: ["text_rewrite"],
    execution: { type: "agent_method", id: "current_agent" }
  });
  const refreshed = await call(client, "refresh_capabilities", { capabilities: [skill] });
  assert.equal(refreshed.changed, true);
  assert.equal(refreshed.verification, "agent_reported");
  const snapshot = await call(client, "list_capabilities", {});
  const listed = snapshot.capabilities.find(item => item.capabilityId === skill.capabilityId);
  assert.ok(listed);
  assert.equal(listed.kind, "skill");
  assert.equal(listed.availability, "ready");
  assert.deepEqual(listed.taskTypes, ["text_rewrite"]);
  assert.deepEqual(listed.execution, skill.execution);
  assert.equal(listed.catalogSource, "agent_reported");
  assert.equal(listed.availabilitySource, "agent_reported");
  assert.equal(listed.bindingSource, "agent_reported");
  assert.equal(snapshot.capabilities.some(item => item.capabilityId === "current_agent"), false);

  for (const invalid of [
    { ...skill, kind: "plugin" },
    { ...skill, execution: { type: "agent_method", id: "other_agent" } }
  ]) {
    await rejected(client, "refresh_capabilities", {
      capabilities: [externalCapability("sdk_replacement"), invalid]
    });
    assert.deepEqual(await call(client, "list_capabilities", {}), snapshot);
  }

  const comparison = await call(client, "compare_capabilities", {
    taskType: "text_rewrite",
    candidates: [{ capabilityId: skill.capabilityId, availability: "ready" }]
  });
  assert.equal(comparison.status, "ready");
  assert.equal(candidate(comparison, skill.capabilityId).fit, "direct");
  assert.equal(candidate(comparison, skill.capabilityId).availabilitySource, "agent_reported");
  assert.equal(selectionOf(comparison).capabilityId, skill.capabilityId);
  const selected = selectionOf(await call(client, "select_capability", {
    comparisonId: comparison.comparisonId,
    candidateId: candidate(comparison, skill.capabilityId).candidateId,
    reason: "user_requested"
  }));
  assert.equal(selected.capabilityId, skill.capabilityId);
  await rejected(client, "report_capability_use", {
    selectionId: selected.selectionId,
    actualCapabilityId: "current_agent",
    outcome: "succeeded"
  });
  const reported = await call(client, "report_capability_use", {
    selectionId: selected.selectionId,
    actualCapabilityId: skill.capabilityId,
    outcome: "succeeded"
  });
  assert.equal(reported.report.actualCapabilityId, skill.capabilityId);
  assert.equal(reported.report.matchesSelection, true);
  assert.equal(reported.report.outcome, "succeeded");
  assert.equal(reported.report.verification, "agent_reported");
  assert.deepEqual(await call(client, "list_capabilities", {}), snapshot);
});

test('stdio initialization advertises task-start routing', async t => {
  const {client}=await sdkSession(t);
  const {CAPABILITY_SERVER_INSTRUCTIONS}=await import('../src/capability-advisor.mjs');
  const filtered=resultData(await client.callTool({name:'list_capabilities',arguments:{taskType:'file_read',limit:1}}));
  assert.equal(filtered.capabilities.length,1);
  assert.ok(filtered.capabilities[0].taskTypes.includes('file_read'));
  assert.equal((await client.callTool({name:'list_capabilities',arguments:{taskType:'../bad'}})).isError,true);
  assert.equal(typeof client.getInstructions(), 'string');
  assert.equal(client.getInstructions(), CAPABILITY_SERVER_INSTRUCTIONS);
  assert.match(client.getInstructions(), /第一次真实业务操作前/u);
  assert.match(client.getInstructions(), /普通的用户可见聊天消息/u);
  const { tools } = await client.listTools();
  for (const name of ['compare_capabilities', 'select_capability']) {
    const tool = tools.find(item => item.name === name);
    assert.match(tool.description, /普通的用户可见聊天消息/u);
    assert.match(tool.description, /selection\.explanation/u);
  }
  const compared = await call(client, 'compare_capabilities', readyFiles);
  assert.deepEqual(compared.coverage, { matchingCount: 2, comparedMatchingCount: 2, omittedCapabilityIds: [] });
  assert.match(compared.selection.explanation, /^采用「本地 CLI」。.*目录优先值/u);
});

test('stdio routing contract requires the exact selected name even after fallback re-comparison', async t => {
  const { client } = await sdkSession(t);
  const instructions = client.getInstructions();
  assert.match(instructions, /多个候选.*换选.*旧入口失败而重新比较/u);
  assert.match(instructions, /第一次真实业务操作前.*必须逐字包含.*完整 candidate\.name 或精确 capabilityId/u);
  assert.match(instructions, /“桌面工具”等泛称不符合要求/u);
  assert.match(instructions, /已观察到旧入口失败/u);
  assert.match(instructions, /首次调用备用入口前/u);
  const { tools } = await client.listTools();
  for (const name of ['compare_capabilities', 'select_capability']) {
    assert.match(tools.find(tool => tool.name === name).description,
      /完整 candidate\.name 或精确 capabilityId/u);
  }
});

test('ordinary one-file reads are discoverable from the advertised list tool before opening the file', async t => {
  const { client } = await sdkSession(t);
  const { tools } = await client.listTools();
  const discovery = tools.find(tool => tool.name === 'list_capabilities');
  for (const guidance of [client.getInstructions(), discovery.description]) {
    assert.match(guidance, /单个文件.*file_read.*首次读取前/u);
  }
  for (const guidance of [client.getInstructions(), discovery.description,
    tools.find(tool => tool.name === 'compare_capabilities').description]) {
    assert.match(guidance, /\.xlsx.*file_read.*requiredTaskTypes.*xlsx_sheet_read/u);
  }
});
