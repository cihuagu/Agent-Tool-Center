import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { BRIDGE_FRESH_MS, currentReferenceVerified } from './bridge-state.mjs';
import { adoptionDisplayCard, createAdoptionProjection, sameAdoptionCard, validAdoption } from './adoption-projection.mjs';
import { copyJson } from './capability-transport.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOLS = new Set([
  "list_capabilities", "refresh_capabilities", "compare_capabilities",
  "select_capability", "report_capability_use", "report_task_status"
]);
const project = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("./capability-mcp.mjs", import.meta.url));
const sdkRequire = () => createRequire(new URL("../package.json", import.meta.url));
const failure = code => Object.assign(new Error("当前桌面聊天助手不可用；未记录原始诊断内容"), { code });

function createClient() {
  const { Client } = sdkRequire()("@modelcontextprotocol/sdk-v1/client/index.js");
  return new Client(
    { name: "agent-tool-center-desktop-chat", version: "0.1.0" },
    { capabilities: {} }
  );
}

function createTransport({ threadId }) {
  const { StdioClientTransport } = sdkRequire()("@modelcontextprotocol/sdk-v1/client/stdio.js");
  const transport = new StdioClientTransport({
    command: "node",
    args: [entry],
    cwd: project,
    env: {
      ATC_STATUS_WINDOW: "1",
      ATC_STATUS_THREAD_ID: threadId,
      ATC_STATUS_DESKTOP_CONTEXT: "1"
    },
    stderr: "pipe"
  });
  transport.stderr?.on("data", () => {});
  transport.stderr?.on("error", () => {});
  return transport;
}

export function createDesktopChatSession({
  threadId,
  transportMode,
  clientFactory = createClient,
  transportFactory = createTransport,
  bridgeClock = () => new Date(),
  bridgeIntervalMs = 5000,
  reportBridge = async (report, options, adoption) => {
    const { requestManager } = await import('./multi-chat-manager.mjs');
    return requestManager({ op: 'bridge', report, ...(adoption ? {adoption} : {}) }, options);
  },
  requestWindow = async (message, options) => {
    const { requestManager } = await import('./multi-chat-manager.mjs');
    return requestManager(message, options);
  },
  modeStateDirectory = join(project, ".cache", "desktop-chat-modes")
} = {}) {
  if (typeof threadId !== "string" || threadId.length !== 36 || !UUID.test(threadId)) {
    throw failure("INVALID_DESKTOP_THREAD");
  }
  if (transportMode === undefined) transportMode = typeof process === "undefined" && clientFactory === createClient &&
    transportFactory === createTransport ? "inmemory" : "stdio";
  if (!["stdio", "inmemory"].includes(transportMode)) throw failure("DESKTOP_TRANSPORT_INVALID");
  const memory = transportMode === "inmemory";
  let connection;
  let memoryPreparing;
  let resultSchema;
  const id = threadId.toLowerCase();
  const modes = new Set(["manual", "recommend", "auto"]);
  const cache = resolve(project, ".cache");
  if (typeof modeStateDirectory !== "string") {
    throw failure("DESKTOP_MODE_STORAGE_FAILED");
  }
  const directory = resolve(modeStateDirectory);
  const withinCache = relative(cache, directory);
  if (isAbsolute(withinCache) || withinCache === ".." || withinCache.startsWith(`..${sep}`)) {
    throw failure("DESKTOP_MODE_STORAGE_FAILED");
  }
  const record = join(directory, `${id}.json`);
  const modeSnapshot = mode => ({ mode, scope: "current_chat", threadId: id });

  async function checkDirectory(create) {
    let current = project;
    for (const part of relative(project, directory).split(sep)) {
      current = join(current, part);
      let stat;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (!create) return false;
        try {
          await fs.mkdir(current);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
        stat = await fs.lstat(current);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw failure("DESKTOP_MODE_STORAGE_FAILED");
      }
    }
    return true;
  }

  async function readMode() {
    if (!await checkDirectory(false)) return "auto";
    let stat;
    try {
      stat = await fs.lstat(record);
    } catch (error) {
      if (error.code === "ENOENT") return "auto";
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw failure("DESKTOP_MODE_STORAGE_FAILED");
    }
    const state = JSON.parse(await fs.readFile(record, "utf8"));
    if (!state || Array.isArray(state) || state.version !== 1 ||
        !modes.has(state.mode) || Object.keys(state).length !== 2) {
      throw failure("DESKTOP_MODE_STORAGE_FAILED");
    }
    return state.mode;
  }

  async function getMode() {
    if (memory) await checkReference(); else refreshReference();
    try {
      const mode = await readMode();
      if (memory) refreshReference();
      return modeSnapshot(mode);
    } catch {
      throw failure("DESKTOP_MODE_STORAGE_FAILED");
    } finally { if (memory) await checkReference("DESKTOP_MODE_STORAGE_FAILED"); }
  }

  async function setMode(mode) {
    if (memory) await checkReference(); else refreshReference();
    if (!modes.has(mode)) throw failure("DESKTOP_MODE_INVALID");
    let temporary;
    let handle;
    try {
      await checkDirectory(true);
      await readMode();
      if (memory) refreshReference();
      const candidate = join(directory, `.${id}.${randomUUID()}.tmp`);
      handle = await fs.open(candidate, "wx", 0o600);
      temporary = candidate;
      await handle.writeFile(JSON.stringify({ version: 1, mode }), "utf8");
      await handle.close();
      handle = undefined;
      // Recheck the destination before replacing an existing record.
      await readMode();
      if (memory) refreshReference();
      await fs.rename(temporary, record);
      temporary = undefined;
      return modeSnapshot(mode);
    } catch {
      throw failure("DESKTOP_MODE_STORAGE_FAILED");
    } finally {
      let cleanupFailed = false;
      if (handle) {
        try { await handle.close(); } catch { cleanupFailed = true; }
      }
      if (temporary) {
        try { await fs.unlink(temporary); } catch { cleanupFailed = true; }
      }
      if (memory) await checkReference("DESKTOP_MODE_STORAGE_FAILED");
      if (cleanupFailed) throw failure("DESKTOP_MODE_STORAGE_FAILED");
    }
  }

  const getBinding = () => ({
    threadId: id, bindingSource: "host_tool_context", controlLevel: "advice_only"
  });
  let client;
  let transport;
  let starting;
  let closing;
  let closed = false;
  let cancelStart;
  let connectTimer;
  const instanceId = randomUUID();
  const startedAt = bridgeClock().toISOString();
  let sequence = 0;
  let bridgeTimer;
  let probing;
  let showing;
  let showOperation;
  const windowExchanges = new Set();
  const windowExchangeLimit = 16;
  let windowCleanupFailed = false;
  let live = false;
  const adoptionProjection = memory ? createAdoptionProjection({received: () => bridgeClock().toISOString()}) : null;
  let adoption;
  let projectedCard;
  function acceptAdoption(name, result) {
    if (closed || !live || !currentReferenceVerified(id, session)) return;
    adoptionProjection.accept(name, result);
    const current = adoptionProjection.current();
    const card = adoptionDisplayCard(current);
    if (card && (current !== projectedCard || !sameAdoptionCard(adoption?.card, card))) {
      projectedCard = current;
      adoption = { card, updatedAt: bridgeClock().toISOString(), revision: (adoption?.revision ?? 0) + 1 };
    }
  }

  let communicationState = 'unverified';
  let lastConfirmedAt = null;
  let referenceState = 'unverified';
  let lastReferenceAt = null;
  function refreshReference() {
    if (closed) { if (memory) throw failure('DESKTOP_SESSION_CLOSED'); return; }
    if (memory && !currentReferenceVerified(id, session)) {
      void close();
      throw failure('DESKTOP_REFERENCE_UNVERIFIED');
    }
    referenceState = currentReferenceVerified(id, session) ? 'verified' : 'unverified';
    if (referenceState === 'verified') lastReferenceAt = bridgeClock().toISOString();
    if (live) publishBridge();
  }
  async function checkReference(code) {
    try { refreshReference(); }
    catch (error) { await close(); throw code ? failure(code) : error; }
  }
  const fresh = at => at !== null && bridgeClock().getTime() >= Date.parse(at) &&
    bridgeClock().getTime() - Date.parse(at) < BRIDGE_FRESH_MS;
  function getBridge() {
    return { state: closed ? 'ended' : communicationState === 'responsive' && fresh(lastConfirmedAt)
      ? 'responsive' : 'unverified', lastConfirmedAt,
    referenceState: !closed && referenceState === 'verified' && fresh(lastReferenceAt)
      ? 'verified' : 'unverified', lastReferenceAt };
  }
  const invalidRequest = ack => ack && ack.ok === false &&
    ack.error === 'invalid request' && Object.keys(ack).length === 2;

  function sendBridge(report, options, display) {
    const send = (settings, card) => {
      try { return Promise.resolve(reportBridge(report, settings, card)).catch(() => null); }
      catch { return Promise.resolve(null); }
    };
    const deadline = Date.now() + (options?.timeoutMs ?? 500);
    const first = send(options, display);
    if (!display) return first;
    return first.then(async ack => {
      const retry = async card => {
        const remaining = deadline - Date.now();
        if (!invalidRequest(ack) || remaining <= 0 || options?.signal?.aborted || closed ||
            sequence !== report.sequence || !currentReferenceVerified(id, session)) return ack;
        return send({...options, timeoutMs:remaining}, card);
      };
      // Older peers may accept adoption without feedback, or just the heartbeat.
      if (Object.hasOwn(display.card, 'userVerdict')) {
        const {userVerdict, ...legacyCard} = display.card;
        ack = await retry({...display, card:legacyCard});
      }
      return retry(undefined);
    });
  }

  function publishBridge(options) {
    const report = { threadId: id, instanceId, sequence: ++sequence, startedAt,
      sentAt: bridgeClock().toISOString(), ...getBridge() };
    // A closed/absent manager and a closed window never affect the six tools.
    const display = adoption && currentReferenceVerified(id, session) && validAdoption(report, adoption)
      ? adoption : undefined;
    const acceptance = sendBridge(report, options, display);
    if (!closed && live && typeof client?.notification === 'function') {
      try { Promise.resolve(client.notification({ method: 'notifications/atc/bridge', params: report }))
        .catch(() => {}); } catch { /* display only */ }
    }
    return {report, acceptance, display};
  }

  async function showMemoryWindow(signal) {
    const operation = showOperation;
    if (!operation || closed || !live || signal.aborted) return {shown:false};
    const options = {signal:operation.abort.signal, timeoutMs:Math.max(1,operation.deadline-Date.now())};
    const cancelled = new Promise(resolve=>{
      if (options.signal.aborted) resolve(null);
      else options.signal.addEventListener('abort',()=>resolve(null),{once:true});
    });
    let resent = false;
    let resequenced = false;
    // A rejection is never an ACK. Allow one clock catch-up transmission and
    // one newly sequenced report if a heartbeat overtakes this show operation.
    while (!options.signal.aborted && !closed && Date.now()<operation.deadline) {
      if (!currentReferenceVerified(id,session)) return {shown:false};
      const {report,acceptance,display}=publishBridge({
        ...options,timeoutMs:Math.max(1,operation.deadline-Date.now())
      });
      let ack=await Promise.race([acceptance,cancelled]);
      if (invalidRequest(ack) && !resent && sequence===report.sequence &&
          !options.signal.aborted && !closed && currentReferenceVerified(id,session) &&
          Date.now()<operation.deadline) {
        await new Promise(resolve=>{
          const done=()=>{clearTimeout(timer);options.signal.removeEventListener('abort',done);resolve();};
          const timer=setTimeout(done,Math.min(10,Math.max(0,operation.deadline-Date.now())));
          options.signal.addEventListener('abort',done,{once:true});
          if(options.signal.aborted)done();
        });
        if(options.signal.aborted || closed || !currentReferenceVerified(id,session) ||
            Date.now()>=operation.deadline)return {shown:false};
        if(sequence===report.sequence) {
          resent = true;
          // Same object, sequence and timestamp; no extra observation/notification.
          const retry = sendBridge(report, {...options,
            timeoutMs:Math.max(1,operation.deadline-Date.now())}, display);
          ack=await Promise.race([retry,cancelled]);
        }
      }
      if (options.signal.aborted || closed || !currentReferenceVerified(id,session) ||
          Date.now()>=operation.deadline) return {shown:false};
      if (!ack || ack.ok!==true || Object.keys(ack).length!==1) {
        if (invalidRequest(ack) && !resequenced && sequence>report.sequence) {
          resequenced=true;
          continue;
        }
        return {shown:false};
      }
      if (windowExchanges.size >= windowExchangeLimit) return {shown:false};
      const exchange=Promise.resolve().then(()=>requestWindow({op:'show_single',threadId:id,
        instanceId,sequence:report.sequence,deadline:operation.deadline,cleanupReceipt:true},
      {...options,timeoutMs:Math.max(1,operation.deadline-Date.now())})).catch(()=>null);
      let timer;
      let expireExchange;
      const entry = {expire:()=>{windowCleanupFailed=true;clearTimeout(timer);expireExchange?.(null);}};
      // Settled history is a sticky bit, never a chain of previous Promises.
      operation.windowExchange=Promise.race([exchange,new Promise(resolve=>{
        expireExchange=resolve;
        timer=setTimeout(()=>{entry.expire();resolve(null);},Math.max(0,operation.deadline-Date.now()));
      })]).then(receipt=>{
        windowCleanupFailed ||= windowReceiptCleanupFailed(receipt);
        return receipt;
      }).finally(()=>{clearTimeout(timer);});
      entry.promise=operation.windowExchange;
      windowExchanges.add(entry);
      // A timed-out adapter can still be genuinely outstanding. Reserve its slot
      // until it settles; the cap prevents endless delayed calls accumulating.
      void exchange.then(()=>windowExchanges.delete(entry));
      const result=await Promise.race([operation.windowExchange,cancelled]);
      return {shown:!closed && !options.signal.aborted && currentReferenceVerified(id,session) &&
        result?.ok===true && result.shown===true && Object.keys(result).length===2};
    }
    return {shown:false};
  }
  function probeBridge() {
    if (!memory) return pingBridge();
    return (async () => {
      await checkReference();
      try { return await pingBridge(); }
      finally { await checkReference(); }
    })();
  }
  function pingBridge() {
    if (closed || !live) return Promise.resolve();
    if (probing) return probing;
    const checkedAt = bridgeClock().toISOString();
    probing = (async () => {
      let deadline;
      try {
        await Promise.race([
          Promise.resolve().then(() => client.ping({ timeout: 2500 })),
          new Promise((_, reject) => { deadline = setTimeout(() => reject(failure('DESKTOP_PING_TIMEOUT')), 2500); })
        ]);
        if (!closed && live && bridgeClock().getTime() - Date.parse(checkedAt) < 2500) {
          // Use the start of the bounded exchange, never report receipt time.
          lastConfirmedAt = checkedAt;
          communicationState = 'responsive';
        } else if (!closed) communicationState = 'unverified';
      } catch {
        if (!closed) communicationState = 'unverified';
      } finally { clearTimeout(deadline); }
      if (closed || !live) return;
      publishBridge();
    })().finally(() => { probing = undefined; });
    return probing;
  }

  function windowReceiptCleanupFailed(receipt) {
    const keys=receipt && typeof receipt==='object' && !Array.isArray(receipt) ? Object.keys(receipt) : [];
    return !((keys.length===2 && receipt.ok===false && receipt.error==='invalid request') ||
      (receipt?.ok===true && ((keys.length===2 && receipt.shown===true) ||
      (keys.length===3 && receipt.shown===false && ['confirmed','shared','no_owned'].includes(receipt.cleanup)))));
  }
  function close() {
    if (closing) return closing;
    const publishEnded = !memory || live;
    closed = true;
    showOperation?.abort.abort();
    live = false;
    clearInterval(bridgeTimer);
    if (publishEnded) publishBridge();
    clearTimeout(connectTimer);
    cancelStart?.();
    // Begin resource reclamation before waiting for any handshake operation.
    const resources = (connection ? [connection] : memoryPreparing
      ? [{ close: async () => { const owned = await memoryPreparing; return owned.close(); } }]
      : [client, transport]).filter(Boolean);
    resources.push({close:async()=>{
      await Promise.all([...windowExchanges].map(entry=>entry.promise));
      return {cleanupFailed:windowCleanupFailed};
    }});
    closing = (async () => {
      let timer;
      try {
        return await Promise.race([
          Promise.allSettled(resources.map(resource =>
            Promise.resolve().then(() => resource.close())
          )).then(results => ({
            cleanupFailed: results.some(result =>
              result.status === "rejected" || result.value?.cleanupFailed === true)
          })),
          new Promise(resolve => {
            timer = setTimeout(() => {
              for (const entry of windowExchanges) entry.expire();
              windowExchanges.clear();
              resolve({ cleanupFailed: true });
            }, memory && showOperation
              ? Math.max(0,Math.min(4500,showOperation.deadline-Date.now())) : 4500);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    })();
    return closing;
  }

  function start() {
    try { refreshReference(); } catch(error) { return Promise.reject(error); }
    return ensureStarted();
  }

  function ensureStarted() {
    if (closed) return Promise.reject(failure("DESKTOP_SESSION_CLOSED"));
    if (starting) return starting;
    const cancelled = new Promise((_, reject) => {
      cancelStart = () => reject(failure("DESKTOP_SESSION_CLOSED"));
    });
    const timeout = new Promise((_, reject) => {
      connectTimer = setTimeout(() => reject(failure("DESKTOP_CONNECT_TIMEOUT")), 10000);
    });
    const handshake = Promise.resolve().then(async () => {
      if (closed) throw failure("DESKTOP_SESSION_CLOSED");
      if (memory) {
        const { createInMemoryConnection } = await import('./capability-memory.mjs');
        if (closed) throw failure('DESKTOP_SESSION_CLOSED');
        memoryPreparing = createInMemoryConnection({showStatusWindow:showMemoryWindow, accept:acceptAdoption});
        const owned = await memoryPreparing;
        if (closed) { await owned.close(); throw failure('DESKTOP_SESSION_CLOSED'); }
        connection = owned;
        client = owned.client;
        transport = owned.transport;
        resultSchema = owned.ResultSchema;
      } else client = clientFactory();
      const previousClose = client.onclose;
      client.onclose = () => {
        // SDK lifecycle callback, not onerror or a ping timeout, proves transport closure.
        void close();
        try { previousClose?.(); } catch { /* no raw diagnostics */ }
      };
      if (closed) throw failure("DESKTOP_SESSION_CLOSED");
      if (!memory) transport = transportFactory({ threadId: id });
      if (closed) throw failure("DESKTOP_SESSION_CLOSED");
      await client.connect(transport);
      if (closed) throw failure("DESKTOP_SESSION_CLOSED");
      const result = await client.listTools(...(memory ? [{}] : []));
      if (closed) throw failure("DESKTOP_SESSION_CLOSED");
      const names = result?.tools;
      if (!Array.isArray(names) || names.length !== TOOLS.size ||
          !names.every(tool => typeof tool?.name === "string" && TOOLS.has(tool.name)) ||
          new Set(names.map(tool => tool.name)).size !== TOOLS.size) {
        throw failure("DESKTOP_TOOL_SET_INVALID");
      }
      if (memory) refreshReference();
      live = true;
      lastConfirmedAt = bridgeClock().toISOString();
      communicationState = 'responsive';
      publishBridge();
      if (bridgeIntervalMs > 0) {
        bridgeTimer = setInterval(() => { void pingBridge().catch(() => {}); }, bridgeIntervalMs);
        bridgeTimer.unref?.();
      }
      return getBinding();
    });
    starting = Promise.race([handshake, cancelled, timeout])
      .catch(async () => {
        const code = closed ? "DESKTOP_SESSION_CLOSED" : "DESKTOP_START_FAILED";
        await close();
        throw failure(code);
      })
      .finally(() => {
        clearTimeout(connectTimer);
        cancelStart = undefined;
      });
    return starting;
  }

  const session = {
    getBinding, start, close, getMode, setMode, getBridge, probeBridge,
    async getSeedCatalogVersion() {
      const receipt = await session.call('list_capabilities', {limit:1});
      if (receipt.isError || !Array.isArray(receipt.structuredContent?.capabilities)) throw failure('DESKTOP_CALL_FAILED');
      const version = receipt.structuredContent.seedCatalogVersion;
      return typeof version === 'string' && /^sha256:[0-9a-f]{64}$/.test(version) ? version : '默认目录版本未知';
    },
    showStatusWindow(...options) {
      const entered = Date.now();
      try { refreshReference(); }
      catch (error) {
        if (!memory) throw error;
        return close().then(() => { throw error; });
      }
      if (options.length !== 0) return Promise.reject(failure('DESKTOP_SHOW_FAILED'));
      if (closed) return Promise.reject(failure('DESKTOP_SESSION_CLOSED'));
      if (showing) return showing;
      let deadlineTimer, referenceTimer;
      if (memory) {
        showOperation={abort:new AbortController(),deadline:entered+20000};
        const operation=showOperation;
        deadlineTimer=setTimeout(()=>operation.abort.abort(),Math.max(1,operation.deadline-Date.now()));
        referenceTimer=setInterval(()=>{
          if (!currentReferenceVerified(id,session)) {operation.abort.abort();void close();}
        },10);
      }
      showing = Promise.resolve().then(async () => {
        await ensureStarted();
        if (closed) throw failure('DESKTOP_SESSION_CLOSED');
        try {
          const ResultSchema = resultSchema ?? sdkRequire()('@modelcontextprotocol/sdk-v1/types.js').ResultSchema;
          const result = await client.request({ method: 'atc/status-window/show', params: {} }, ResultSchema,
            memory ? {timeout:Math.max(1,showOperation.deadline-Date.now()),signal:showOperation.abort.signal} : { timeout: 10000 });
          if (closed || !result || Array.isArray(result) || Object.keys(result).length !== 1 ||
              typeof result.shown !== 'boolean') throw failure('DESKTOP_SHOW_FAILED');
          return { shown: result.shown };
        } catch {
          if (memory && !closed && currentReferenceVerified(id,session) && showOperation.abort.signal.aborted)
            return {shown:false};
          throw failure('DESKTOP_SHOW_FAILED');
        }
        finally { if (memory) await checkReference('DESKTOP_SHOW_FAILED'); }
      }).finally(async () => {
        clearInterval(referenceTimer);
        const operation=showOperation;
        operation?.abort.abort();
        if (operation?.windowExchange && Date.now()<operation.deadline) {
          let timer;
          try {
            await Promise.race([operation.windowExchange,new Promise(resolve=>{
              timer=setTimeout(resolve,Math.max(0,operation.deadline-Date.now()));
            })]);
          } finally {clearTimeout(timer);}
        }
        clearTimeout(deadlineTimer);showOperation=undefined;showing = undefined;
      });
      return showing;
    },
    async call(name, args) {
      try { refreshReference(); }
      catch (error) { if (memory) await close(); throw error; }
      try {
        if (memory) {
          try { args = copyJson(args); } catch { throw failure('DESKTOP_CALL_FAILED'); }
        }
        if (typeof name !== "string" || !TOOLS.has(name)) {
          throw failure("DESKTOP_TOOL_NOT_ALLOWED");
        }
        if (closed) throw failure("DESKTOP_SESSION_CLOSED");
        if (name === "compare_capabilities") {
          let mode;
          try { mode = await readMode(); }
          catch { throw failure('DESKTOP_MODE_STORAGE_FAILED'); }
          if (args != null && Object.hasOwn(args, "mode") && args.mode !== mode) {
            throw failure("DESKTOP_MODE_CONFLICT");
          }
          args = { ...args, mode };
        }
        await ensureStarted();
        if (closed) throw failure("DESKTOP_SESSION_CLOSED");
        if (memory) refreshReference();
        try {
          const result = await client.callTool({ name, arguments: args });
          if (memory) {
            try { refreshReference(); }
            catch (error) { await close(); throw error; }
          }
          if (closed) throw failure('DESKTOP_SESSION_CLOSED');
          return result;
        } catch {
          throw failure("DESKTOP_CALL_FAILED");
        }
      } finally { if (memory) await checkReference("DESKTOP_CALL_FAILED"); }
    }
  };
  return session;
}
