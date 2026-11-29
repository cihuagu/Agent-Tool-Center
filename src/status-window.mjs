import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCodexObserver, selectedThread } from "./codex-observer.mjs";
import { createBridgeState } from './bridge-state.mjs';
import { createWindowPreference } from './status-window-preference.mjs';
import { validateHookEvent } from './multi-chat-state.mjs';
import { createAdoptionProjection } from './adoption-projection.mjs';

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;
const TOOL = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERRORS = new Set([
  "OBSERVER_SOURCE_UNAVAILABLE", "OBSERVER_SOURCE_CLOSED", "OBSERVER_RESPONSE_LIMIT",
  "OBSERVER_PROTOCOL_ERROR", "OBSERVER_READ_FAILED", "OBSERVER_RPC_TIMEOUT",
  "OBSERVER_CLEANUP_FAILED"
]);
const DIAGNOSTIC = "原生状态窗显示通道不可用；聊天仍可继续，未记录原始诊断内容。\n";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const iso = value => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value));
const time = value => iso(value) ? new Date(value).toISOString() : null;

function scope(value) {
  try { return value === null ? null : selectedThread(value); } catch { return null; }
}

export function createStatusProjection({
  threadId = null, now = () => new Date(), desktopMode = false, bridgeCapacityFull = () => false,
  hookObservation = false, currentAdoption
} = {}) {
  const thread = scope(threadId);
  const bridges = createBridgeState({ clock: now });
  let hasBridge = false;
  function acceptBridge(report) {
    if (!thread || report?.threadId !== thread || !bridges.accept(report)) return false;
    hasBridge = true;
    return true;
  }
  function bridgeSnapshot() {
    const entry = bridges.snapshot()[0];
    if (entry && bridgeCapacityFull()) return { state: 'unverified', lastConfirmedAt: entry.lastConfirmedAt,
      referenceState: 'unverified', lastReferenceAt: entry.lastReferenceAt };
    return entry ? { state: entry.state, lastConfirmedAt: entry.lastConfirmedAt,
      referenceState: entry.referenceState, lastReferenceAt: entry.lastReferenceAt }
      : { state: 'unknown', lastConfirmedAt: null, referenceState: 'unverified', lastReferenceAt: null };
  }
  const seen = new Set();
  const history = [];
  const hostStates = new Map();
  let hostCurrent = null;
  let latestSourceAt = null;
  let observer = { state: "unconnected", threadId: thread };
  let hookCurrent = null;
  let hookLastAt = null;
  let hookTurn = null;
  let hookClosed = false;
  let hookTurnAt = null;
  let hookCapacityLimited = false;
  let hookRetiredAt = null;
  const hookCalls = new Map();
  const hookTurns = new Map();
  const received = () => now().toISOString();

  function remember(key) {
    if (seen.has(key)) return false;
    seen.add(key);
    while (seen.size > 400) seen.delete(seen.values().next().value);
    return true;
  }

  function append(entry) {
    history.push(entry);
    if (history.length > 100) history.shift();
  }

  const adoption = createAdoptionProjection({ received, append, remember, hasSeen: key => seen.has(key) });

  function observe(event) {
    if (!thread || !object(event) || event.source !== "codex-observer" ||
        event.controllability !== "observable" || event.threadId !== thread ||
        !matches(TOKEN, event.callId)) return;
    const raw = ["codex.recorded.function", "codex.recorded.custom"].includes(event.toolId);
    const unscoped = desktopMode === true && raw &&
      event.turnId === null && event.scope === "thread_tail";
    if (!unscoped && (!matches(TOKEN, event.turnId) ||
        (event.scope !== undefined && event.scope !== "recent_turns"))) return;
    let state;
    if (raw) {
      const expectedKind = event.toolId === "codex.recorded.function" ? "function_call" : "custom_tool_call";
      if (event.rawKind !== expectedKind || !matches(TOOL, event.toolName)) return;
      if (event.status === "completed" && event.sourceStatus === "returned") state = "returned";
      else if (event.status === "queued" && event.sourceStatus === "recorded") state = "recorded";
      else return;
    } else if (desktopMode === true && event.toolId === "codex.native.mcp") {
      if (!matches(TOOL, event.serverName) || !matches(TOOL, event.toolName)) return;
      if (event.status === "completed" && event.sourceStatus === "completed") state = "returned";
      else if (event.status === "running" && event.sourceStatus === "inProgress") state = "running";
      else if (event.status === "failed" && event.sourceStatus === "failed") state = "failed";
      else return;
    } else if (event.toolId === "codex.native.terminal") {
      const sourceStatuses = {
        running: "inProgress", denied: "declined", failed: "failed", succeeded: "completed"
      };
      if (typeof event.status !== "string" || !Object.hasOwn(sourceStatuses, event.status) ||
          !(event.sourceStatus === sourceStatuses[event.status] ||
            (event.status === "failed" && event.sourceStatus === "completed"))) return;
      state = event.status === "succeeded" && event.exitCode !== 0 ? "unknown" : event.status;
    } else return;
    const callKey = JSON.stringify([thread, event.turnId, event.toolId, event.callId]);
    const terminal = !["running", "recorded"].includes(state);
    if (desktopMode === true) {
      const previous = hostStates.get(callKey);
      if (previous?.terminal && !terminal) return;
      hostStates.delete(callKey);
      hostStates.set(callKey, { terminal });
      while (hostStates.size > 400) hostStates.delete(hostStates.keys().next().value);
    }
    if (!remember(`host:${thread}:${event.turnId}:${event.callId}:${event.status}`)) return;
    const entry = {
      source: "codex-observer", state, capabilityId: event.toolId,
      threadId: thread, turnId: event.turnId, callId: event.callId,
      receivedAt: received(),
      ...(iso(event.at) ? { at: time(event.at) } : {}),
      ...(iso(event.startedAt) ? { startedAt: time(event.startedAt) } : {}),
      ...(iso(event.completedAt) ? { completedAt: time(event.completedAt) } : {}),
      ...(integer(event.durationMs) ? { durationMs: event.durationMs } : {}),
      ...(Number.isSafeInteger(event.exitCode) ? { exitCode: event.exitCode } : {}),
      ...(matches(TOOL, event.toolName) ? { toolName: event.toolName } : {}),
      ...(desktopMode === true ? {
        scope: unscoped ? "thread_tail" : "recent_turns",
        ...(matches(TOOL, event.serverName) ? { serverName: event.serverName } : {})
      } : {})
    };
    append(entry);
    if (desktopMode !== true) return;
    const at = time(event.at);
    const sourceAt = at === null ? null : Date.parse(at);
    const sameCall = hostCurrent && hostCurrent.callId === event.callId &&
      hostCurrent.turnId === event.turnId && hostCurrent.capabilityId === event.toolId;
    const candidate = {
      ...entry,
      at,
      durationMs: integer(event.durationMs) ? event.durationMs : null,
      ordering: at === null ? "unknown" : "source_time"
    };
    if (sourceAt !== null) {
      if (latestSourceAt === null || sourceAt >= latestSourceAt) {
        latestSourceAt = sourceAt;
        hostCurrent = candidate;
      } else if (sameCall && terminal) {
        hostCurrent = {
          ...hostCurrent, state, receivedAt: entry.receivedAt,
          durationMs: candidate.durationMs
        };
      }
    } else if (!hostCurrent || sameCall) {
      hostCurrent = sameCall ? {
        ...hostCurrent, state, receivedAt: entry.receivedAt,
        durationMs: candidate.durationMs, ordering: "unknown"
      } : candidate;
    } else {
      hostCurrent = { ...hostCurrent, ordering: "unknown" };
    }
  }

  function acceptHook(event) {
    if (!desktopMode || !validateHookEvent(event) || event.sessionId !== thread || event.subagent ||
        now().getTime() - Date.parse(event.at) >= 300000) return false;
    if (event.event === 'UserPromptSubmit') {
      if (hookTurn === event.turnId || hookTurns.has(event.turnId) ||
          (hookLastAt !== null && event.at < hookLastAt) ||
          (hookRetiredAt !== null && event.at <= hookRetiredAt)) return false;
      advanceHookTurn(event.turnId, event.at);
      return false;
    }
    if (['Stop', 'Interrupt', 'SessionEnd'].includes(event.event)) {
      if ((event.turnId === hookTurn || event.event === 'SessionEnd') &&
          (hookLastAt === null || event.at >= hookLastAt)) {
        hookClosed = true; hookLastAt = event.at;
        hookCurrent = null;
      }
      return false;
    }
    if (!['PreToolUse','PostToolUse'].includes(event.event) || !event.toolUseId || !event.toolName ||
        hookClosed || (hookTurn !== null && event.turnId !== hookTurn) ||
        (hookTurnAt !== null && event.at < hookTurnAt) ||
        (hookTurnAt === null && hookLastAt !== null && event.at < hookLastAt)) return false;
    const prior = hookCalls.get(event.toolUseId);
    if (event.event === 'PreToolUse') {
      if (prior) return false;
      if (hookCalls.size >= 400) { hookCapacityLimited = true; return false; }
    } else {
      if (!prior) {
        // A received return without a start is not displayable, but must fence
        // a later start for that call. Keep this memory bounded and fail closed.
        if (hookCalls.size < 400) hookCalls.set(event.toolUseId, {state:'returned'});
        else hookCapacityLimited = true;
        return false;
      }
      if (prior.state !== 'running' || prior.toolName !== event.toolName || event.at < prior.at) return false;
    }
    hookTurn = event.turnId;
    if (hookLastAt === null || event.at > hookLastAt) hookLastAt = event.at;
    const entry = {source:'host-hook', state:event.event === 'PreToolUse' ? 'running' : 'returned',
      capabilityId:'host.hook', threadId:thread, turnId:event.turnId, callId:event.toolUseId,
      toolName:event.toolName, event:event.event, at:event.at, receivedAt:received(),
      scope:'hook_thread', ordering:'hook_emission_time'};
    hookCalls.set(event.toolUseId,entry);
    if (!hookCurrent || entry.at >= hookCurrent.at) hookCurrent = entry;
    append(entry);
    return true;
  }

  function advanceHookTurn(turnId, at) {
    if (hookTurn) hookTurns.set(hookTurn, hookTurnAt ?? hookLastAt);
    while (hookTurns.size > 400) {
      const [id, retiredAt] = hookTurns.entries().next().value;
      hookTurns.delete(id);
      hookRetiredAt = retiredAt;
    }
    hookTurn = turnId; hookClosed = false; hookCalls.clear(); hookLastAt = at;
    hookTurnAt = at; hookCurrent = null; hookCapacityLimited = false;
  }

  function setObserverStatus(value) {
    if (!object(value) || !thread || value.threadId !== thread) return;
    observer = {
      state: ["stopped", "starting", "observing", "stopping", "error", "unconnected"].includes(value.state)
        ? value.state : "unknown",
      threadId: thread,
      lastReadAt: time(value.lastReadAt),
      lastErrorCode: value.lastErrorCode == null ? null
        : ERRORS.has(value.lastErrorCode) ? value.lastErrorCode : "OBSERVER_READ_FAILED",
      cleanupFailed: value.cleanupFailed === true
    };
    if (object(value.coverage)) {
      observer.coverage = {
        limit: 20,
        turnCount: integer(value.coverage.turnCount) ? Math.min(20, value.coverage.turnCount) : 0,
        hasMore: value.coverage.hasMore === true
      };
      if (object(value.coverage.raw)) {
        observer.coverage.raw = {
          available: value.coverage.raw.available === true,
          truncated: value.coverage.raw.truncated === true,
          maxBytes: 2 * 1024 * 1024,
          skippedLines: integer(value.coverage.raw.skippedLines) ? value.coverage.raw.skippedLines : 0
        };
        if (desktopMode === true) {
          observer.coverage.raw.unscopedItems = integer(value.coverage.raw.unscopedItems)
            ? value.coverage.raw.unscopedItems : 0;
        }
      }
    }
  }

  return {
    accept: adoption.accept, observe, setObserverStatus, acceptBridge, acceptHook,
    // Manager-owned control metadata only: no historical tool replay.
    syncHookContext(context) {
      if (context?.turnId === hookTurn && context?.capacityLimited === true) hookCapacityLimited = true;
      if (!desktopMode || !context || !matches(UUID, context.turnId) || !iso(context.at) ||
          typeof context.closed !== 'boolean') return;
      if (hookTurn !== context.turnId && !hookTurns.has(context.turnId) &&
          (hookLastAt === null || context.at >= hookLastAt) &&
          (hookRetiredAt === null || context.at > hookRetiredAt))
        advanceHookTurn(context.turnId, context.at);
      if (hookTurn === context.turnId && context.closed) { hookClosed = true; hookCurrent = null; }
      if (hookTurn === context.turnId && context.capacityLimited === true) hookCapacityLimited = true;
    },
    snapshot: () => structuredClone({
      current: currentAdoption ? currentAdoption() : adoption.current(), history, observer,
      ...(currentAdoption ? {adoptionIpcAuthenticated:false} : {}),
      displayMode: desktopMode === true ? "desktop" : "advisor", hostCurrent,
      ...(hookObservation || hookCurrent ? {hookCurrent: hookCurrent &&
        now().getTime()-Date.parse(hookCurrent.receivedAt) < 300000 ? hookCurrent : null,
        hook:{source:'host-hook', ipcAuthenticated:false, capacityLimited:hookCapacityLimited,
        state:!hookCurrent || now().getTime()-Date.parse(hookCurrent.receivedAt) >= 300000 ? 'unverified' : 'recent_event',
        lastEventAt:hookLastAt}} : {}),
      ...(hasBridge ? { bridge: bridgeSnapshot() } : {})
    })
  };
}

// Cleanup is bounded even when an injected/failed resource ignores cancellation.
async function windowCleanup(operations) {
  let timer;
  try {
    return await Promise.race([
      Promise.allSettled(operations).then(outcomes => ({ cleanupFailed: outcomes.some(outcome =>
        outcome.status === 'rejected' || outcome.value?.cleanupFailed === true) })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ cleanupFailed: true }), 4500); })
    ]);
  } finally { clearTimeout(timer); }
}

export function createStatusWindow({
  threadId = null,
  desktopMode = false,
  rendererFactory = createNativeRenderer,
  createObserver = createCodexObserver,
  onDiagnostic = message => process.stderr.write(message),
  statusRefreshIntervalMs = 2000,
  observeHost = true,
  requireCleanupConfirmation = false,
  onUserClose = () => {},
  projection: sharedProjection,
  signal
} = {}) {
  const thread = scope(threadId);
  const projection = sharedProjection ?? createStatusProjection({ threadId: thread, desktopMode });
  let renderer;
  let creation;
  let creationRejected = false;
  let observer;
  let starting;
  let closing;
  let stopped = false;
  let displayed = false;
  let userCloseReported = false;
  let timer;
  const execution = new AbortController();
  let cancelStart;
  const cancelled = new Promise(resolve => { cancelStart = () => resolve({ shown: false }); });
  const abort = () => { void close(); };
  signal?.addEventListener('abort', abort, { once: true });
  const diagnose = () => { try { onDiagnostic(DIAGNOSTIC); } catch { /* display only */ } };

  function fail() {
    diagnose();
    void close();
  }

  function render() {
    if (stopped || !renderer) return;
    try {
      if (observer) projection.setObserverStatus(observer.getStatus());
      const written = renderer.write(projection.snapshot());
      if (written?.then) void written.catch(fail);
    } catch { fail(); }
  }

  function start() {
    if (starting) return starting;
    if (signal?.aborted) void close();
    if (stopped) return Promise.resolve({ shown: false });
    const initialize = (async () => {
      try {
        creation = Promise.resolve(rendererFactory({
          signal: execution.signal,
          onClose: () => { void close(); },
          onUserClose: () => {
            if (userCloseReported) return;
            userCloseReported = true;
            try { onUserClose(); } finally { void close(); }
          }
        })).catch(error => { creationRejected = true; throw error; });
        renderer = await creation;
        if (stopped || execution.signal.aborted) return { shown: false };
        render();
        if (stopped) return;
        if (!observeHost && statusRefreshIntervalMs > 0) {
          timer = setInterval(render, statusRefreshIntervalMs);
          timer.unref?.();
        }
        if (thread && observeHost) {
          observer = createObserver({
            includeMcp: desktopMode === true,
            includeUnscopedTrace: desktopMode === true,
            publish(event) {
              if (stopped) return;
              projection.observe(event);
              render();
            }
          });
          // Actual Shown acknowledgement is independent of the first observer read.
          void Promise.resolve(observer.start({ threadId: thread })).then(() => {
            if (stopped) return;
            render();
            if (!stopped && statusRefreshIntervalMs > 0) {
              timer = setInterval(render, statusRefreshIntervalMs);
              timer.unref?.();
            }
          }).catch(() => { if (!stopped) fail(); });
        }
        const shown = renderer.shown ? await renderer.shown : false;
        displayed = shown === true && !stopped && !execution.signal.aborted;
        if ((renderer.shown || !observeHost) && !displayed && !stopped) {
          return { shown: false, ...await close(true) };
        }
        return { shown: displayed };
      } catch { if (!stopped) fail(); return { shown: false }; }
    })();
    starting = Promise.race([initialize, cancelled]);
    return starting;
  }

  function close(awaitCleanup = false) {
    if (closing) return closing;
    stopped = true;
    displayed = false;
    clearInterval(timer);
    execution.abort();
    if (!awaitCleanup) cancelStart();
    signal?.removeEventListener('abort', abort);
    closing = Promise.resolve().then(async () => {
      // Stop promptly even when the initial observer read is still pending.
      const result = await windowCleanup([
        observer ? Promise.resolve().then(() => observer.stop()) : Promise.resolve(),
        // Own and reap even a late renderer; never write to it after shutdown.
        creation ? creation.then(async value => {
          const result = await value.close();
          return { cleanupFailed: requireCleanupConfirmation
            ? result?.cleanupFailed !== false : result?.cleanupFailed === true };
        },
          () => undefined) : Promise.resolve()
      ]);
      if (result.cleanupFailed) diagnose();
      return result;
    });
    return closing;
  }

  return {
    start, close, refresh: render, isShown: () => displayed && !stopped,
    hasRendererOwnership: () => !!creation && !creationRejected,
    acceptBridge(report) {
      if (stopped) return false;
      const accepted = projection.acceptBridge(report);
      if (accepted) render();
      return accepted;
    },
    accept(name, response) {
      if (stopped) return;
      projection.accept(name, response);
      render();
    },
    getSnapshot: () => projection.snapshot()
  };
}

export function createStatusWindowSession({ threadId, preferenceDirectory, preferenceFactory = createWindowPreference, ...options }) {
  const preference = preferenceFactory({ threadId, directory: preferenceDirectory });
  let adoptionInstanceId;
  const projection = createStatusProjection({ threadId, desktopMode: options.desktopMode, now:options.now,
    bridgeCapacityFull:options.bridgeCapacityFull, hookObservation:options.hookObservation,
    currentAdoption:options.currentAdoption && (() => options.currentAdoption(adoptionInstanceId)) });
  let controller, generation, starting, active, closing;
  let pendingHide = Promise.resolve();
  let ended = false;
  let cleanupFailed = false;
  const diagnose = () => {
    try { (options.onDiagnostic ?? (message => process.stderr.write(message)))(DIAGNOSTIC); } catch { /* fixed only */ }
  };
  async function open(explicit, operation) {
    const unavailable = () => ended || cleanupFailed || operation.abort.signal.aborted;
    const neverOwned = () => ({shown:false, ...(options.requireCleanupConfirmation ? {cleanup:'no_owned'} : {})});
    if (unavailable()) return neverOwned();
    try {
      await pendingHide;
      const cleanup = await controller?.close();
      if (cleanup?.cleanupFailed) cleanupFailed = true;
      await pendingHide;
      if (unavailable()) return neverOwned();
      const state = await preference.claim(explicit, { signal: operation.abort.signal });
      if (unavailable() || state.hidden) return neverOwned();
      generation = state.generation;
      const ownedGeneration = generation;
      const owned = createStatusWindow({ ...options, threadId, projection, signal: operation.abort.signal,
        onUserClose() {
          if (controller !== owned || generation !== ownedGeneration) return;
          // Queue persistence immediately; a later explicit show awaits both this and owned cleanup.
          pendingHide = pendingHide.then(async () => {
            if (await preference.hide(ownedGeneration) !== true) throw new Error('hide unconfirmed');
          }).catch(() => { cleanupFailed = true; diagnose(); });
        }
      });
      adoptionInstanceId = operation.adoptionInstanceId;
      controller = owned;
      operation.controller = owned;
      const result = await owned.start();
      cleanupFailed ||= result?.cleanupFailed === true;
      const shown = !unavailable() && controller === owned && result?.shown === true;
      if (shown) return {shown:true};
      if (!options.requireCleanupConfirmation) return {shown:false};
      const released = await owned.close();
      cleanupFailed ||= released?.cleanupFailed === true;
      return {shown:false,cleanup:!owned.hasRendererOwnership() ? 'no_owned'
        : released?.cleanupFailed === false && !cleanupFailed ? 'confirmed' : 'unconfirmed'};
    } catch { diagnose(); return { shown: false }; }
  }
  function begin(explicit, instanceId) {
    const operation = { abort: new AbortController(), automatic: !explicit, waiters: 0, done: false,
      adoptionInstanceId:instanceId };
    active = operation;
    operation.promise = Promise.resolve().then(() => open(explicit, operation)).finally(() => {
      operation.done = true;
      if (active === operation) active = undefined;
    });
    return operation;
  }
  function wait(operation, signal) {
    // Each SDK request owns a waiter, not the shared operation. Only the last
    // canceled waiter may abort the unfinished operation, including joined startup.
    return new Promise(resolve => {
      operation.waiters++;
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', cancel);
        operation.waiters--;
        resolve(result);
      };
      const cancel = () => {
        if (settled) return;
        if (!options.requireCleanupConfirmation) {
          finish({ shown: false });
          if (!operation.done && operation.waiters === 0) operation.abort.abort();
          return;
        }
        // Withdraw this waiter before deciding ownership. Other live waiters and
        // an acknowledged displayed window retain their resource.
        if (operation.waiters > 1 || operation.controller?.isShown()) {
          finish({shown:false,cleanup:'shared'});return;
        }
        signal?.removeEventListener('abort', cancel);
        settled=true;operation.waiters--;
        operation.abort.abort();
        void (async()=>{
          await operation.promise;
          const owned=operation.controller;
          const result=await owned?.close();
          await pendingHide;
          cleanupFailed ||= result?.cleanupFailed === true;
          resolve({shown:false,cleanup:owned?.hasRendererOwnership()
            ? result?.cleanupFailed === false && !cleanupFailed ? 'confirmed' : 'unconfirmed'
            : 'no_owned'});
        })().catch(()=>resolve({shown:false,cleanup:'unconfirmed'}));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      operation.promise.then(finish);
    });
  }
  function showStatusWindow({ signal, adoptionInstanceId: instanceId } = {}) {
    if (ended || cleanupFailed || signal?.aborted) return Promise.resolve({ shown: false,
      ...(options.requireCleanupConfirmation ? {cleanup:'no_owned'} : {}) });
    if (controller?.isShown()) {
      if (instanceId && instanceId !== adoptionInstanceId) {
        adoptionInstanceId = instanceId;
        controller.refresh();
      }
      return Promise.resolve({ shown: true });
    }
    const operation = active && !active.abort.signal.aborted ? active : begin(true, instanceId);
    return wait(operation, signal).then(result => {
      if (ended || signal?.aborted) return { shown: false, ...(result.cleanup ? {cleanup:result.cleanup} : {}) };
      // A hidden/failed automatic start may be explicitly reopened. A successful
      // one retains its controller, observer and local UI state.
      return operation.automatic && !result.shown ? showStatusWindow({ signal, adoptionInstanceId:instanceId }) : result;
    });
  }
  return {
    start() {
      if (ended) return Promise.resolve({ shown: false });
      if (!starting) {
        const operation = active ?? begin(false);
        operation.automatic = true;
        starting = operation.promise;
      }
      return starting;
    },
    showStatusWindow,
    async reclaim() {
      // Mark ownership ended synchronously before yielding. A failed cleanup stays
      // in the manager's bounded map forever; it must never be reconstructed.
      if (ended || cleanupFailed || active || controller?.isShown()) return false;
      const result = await this.close();
      return result.cleanupFailed === false;
    },
    close() {
      if (closing) return closing;
      ended = true;
      active?.abort.abort();
      const stop = controller?.close();
      closing = (async () => {
        const result = await windowCleanup([stop, starting, active?.promise,
          Promise.resolve().then(async () => {
            await stop;
            // The owned pipe can deliver UserClosed while renderer.close drains it.
            await pendingHide;
            return controller?.close();
          })]);
        cleanupFailed ||= result.cleanupFailed;
        return { cleanupFailed };
      })();
      return closing;
    },
    acceptBridge(report) {
      if (ended) return false;
      const accepted = projection.acceptBridge(report);
      if (accepted) controller?.refresh();
      return accepted;
    },
    accept(name, result) {
      if (ended) return;
      projection.accept(name, result); controller?.refresh();
    },
    acceptHook(event) {
      if (ended || !controller?.isShown()) return false;
      const accepted = projection.acceptHook(event);
      controller.refresh();
      return accepted;
    },
    syncHookContext(context) {
      if (ended) return;
      projection.syncHookContext(context);
      controller?.refresh();
    },
    getSnapshot: () => projection.snapshot()
  };
}

export function createWindowSignalParser(onSignal) {
  let line = '', oversized = false;
  return {
    push(bytes) {
      for (const byte of bytes) {
        if (byte === 10) {
          if (!oversized) {
            if (line === 'ATC_WINDOW_SHOWN_V1' || line === 'ATC_WINDOW_SHOWN_V1\r') onSignal('shown');
            if (line === 'ATC_WINDOW_USER_CLOSED_V1' || line === 'ATC_WINDOW_USER_CLOSED_V1\r') onSignal('user_closed');
          }
          line = ''; oversized = false;
        } else if (!oversized) {
          if (line.length >= 32) { line = ''; oversized = true; }
          else line += String.fromCharCode(byte);
        }
      }
    }
  };
}

export async function createNativeRenderer({
  onClose, onUserClose = () => {}, mode = "single_chat", language = process.env.ATC_UI_LANGUAGE ?? "zh-CN", signal
}) {
  signal?.throwIfAborted();
  if (language !== "en" && language !== "zh-CN") {
    throw new Error("STATUS_WINDOW_INVALID_LANGUAGE");
  }
  if (mode !== "single_chat" && mode !== "multi_chat") {
    throw new Error("STATUS_WINDOW_INVALID_MODE");
  }
  if (process.platform !== "win32") throw new Error("STATUS_WINDOW_UNAVAILABLE");
  const project = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
  const source = mode === "single_chat"
    ? path.join(project, "src", "status-window", "AgentStatusWindow.cs")
    : path.join(project, "src", "MultiChatWindow.cs");
  const bytes = await readFile(source);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const cache = path.join(project, ".cache", "status-window");
  const directory = path.join(cache, hash);
  await mkdir(directory, { recursive: true });
  const resolvedProject = await realpath(project);
  const resolvedDirectory = await realpath(directory);
  const relative = path.relative(resolvedProject, resolvedDirectory);
  if (relative.startsWith("..") || path.isAbsolute(relative) ||
      path.relative(path.join(resolvedProject, ".cache", "status-window"), resolvedDirectory) !== hash) {
    throw new Error("STATUS_WINDOW_CACHE_INVALID");
  }
  const executable = path.join(resolvedDirectory, `AgentStatusWindow-${randomUUID()}.exe`);
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new Error("STATUS_WINDOW_COMPILER_UNAVAILABLE");
  let compiler;
  for (const framework of ["Framework64", "Framework"]) {
    const candidate = path.join(root, "Microsoft.NET", framework, "v4.0.30319", "csc.exe");
    try { await access(candidate); compiler = candidate; break; } catch { /* fixed fallback */ }
  }
  if (!compiler) throw new Error("STATUS_WINDOW_COMPILER_UNAVAILABLE");
  signal?.throwIfAborted();
  await new Promise((resolve, reject) => {
    execFile(compiler, [
      "/nologo", "/target:winexe", "/codepage:65001",
      "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
      "/reference:System.Web.Extensions.dll", `/out:${executable}`, source
    ], {
      windowsHide: true, timeout: 15000, maxBuffer: 128 * 1024, encoding: "utf8", signal
    }, error => error ? reject(new Error("STATUS_WINDOW_COMPILE_FAILED")) : resolve());
  });

  signal?.throwIfAborted();
  const child = spawn(executable, [], {
    windowsHide: false, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ATC_UI_LANGUAGE: language }
  });
  let closed = false;
  let notified = false;
  let blocked = false;
  let pending = null;
  let closing;
  let exited = false;
  let acknowledge = () => {};
  let shownTimer;
  let userClosed = false;
  let confirmedShown = false;
  const shown = new Promise(resolve => {
    let settled = false;
    acknowledge = value => {
      if (settled) return;
      settled = true; confirmedShown = value === true; clearTimeout(shownTimer); resolve(value);
    };
    shownTimer = setTimeout(() => acknowledge(false), 2500);
  });
  const exit = new Promise(resolve => {
    child.once("close", () => { exited = true; resolve(); notify(); });
  });
  function notify() {
    if (notified) return;
    notified = true;
    acknowledge(false);
    onClose();
  }
  const signals = createWindowSignalParser(signal => {
    if (signal === 'shown' && !closed && !notified) acknowledge(true);
    if (signal === 'user_closed' && !userClosed) { userClosed = true; onUserClose(); }
  });
  child.stdout.on("data", bytes => signals.push(bytes));
  child.stderr.on("data", () => {});
  child.stdout.on("error", notify);
  child.stderr.on("error", notify);
  child.on("error", notify);
  child.stdin.on("error", notify);
  if (mode === 'multi_chat') {
    child.stdout.on('end', notify);
    child.stdout.on('close', notify);
    child.stderr.on('end', notify);
    child.stderr.on('close', notify);
    child.stdin.on('close', notify);
  }
  child.stdin.on("drain", () => {
    blocked = false;
    if (pending !== null && !closed && !notified) {
      const line = pending;
      pending = null;
      try { blocked = !child.stdin.write(line); } catch { notify(); }
    }
  });
  const renderer = {
    shown,
    write(snapshot) {
      if (closed || notified) return;
      const line = `${JSON.stringify(snapshot)}\n`;
      const limit = mode === "single_chat" ? 100 * 1024 : 256 * 1024;
      if (Buffer.byteLength(line, "utf8") > limit) throw new Error("STATUS_WINDOW_SNAPSHOT_LIMIT");
      if (blocked) pending = line;
      else blocked = !child.stdin.write(line);
    },
    close() {
      if (closing) return closing;
      closed = true;
      signal?.removeEventListener('abort', abortRenderer);
      acknowledge(false);
      pending = null;
      closing = (async () => {
        if (!confirmedShown) {
          // EOF grace can let an unconfirmed form show after its last waiter cancels.
          try { child.kill(); } catch { /* only this owned child */ }
        } else {
          try { child.stdin.end(); }
          catch { try { child.kill(); } catch { /* only this owned child */ } }
        }
        let timer;
        try {
          await Promise.race([exit, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
        } finally { clearTimeout(timer); }
        if (!exited) {
          try { child.kill(); } catch { /* only this owned child */ }
          try {
            await Promise.race([exit, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
          } finally { clearTimeout(timer); }
        }
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        return { cleanupFailed: !exited };
      })();
      return closing;
    }
  };
  function abortRenderer() { void renderer.close(); }
  signal?.addEventListener('abort', abortRenderer, { once: true });
  if (signal?.aborted) abortRenderer();
  return renderer;
}
