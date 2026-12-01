import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMultiChatState, validateHookEvent } from './multi-chat-state.mjs';
import { validateBridgeReport } from './bridge-state.mjs';
import { ADOPTION_FRESH_MS, sameAdoptionCard, validAdoption } from './adoption-projection.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_FRAME = 16 * 1024;
const MAX_RESPONSE = 256 * 1024;
const confirmationBudget = ms => ms + 2 * Math.min(ms, 3500);
// 20s renderer + two bounded 3.5s cleanups + 500ms IPC. Supervisor: 28s.
const MAX_CONFIRMATION_TIMEOUT_MS = 27500;
const MAX_PENDING_SHOWS = 12; // Reserve four of the existing sixteen socket slots.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function endpointFor(projectRoot, username = os.userInfo().username, platform = os.platform()) {
  const resolved = platform === 'win32'
    ? path.win32.resolve(projectRoot).toLowerCase()
    : path.resolve(projectRoot);
  const hash = createHash('sha256').update(`${username}\0${resolved}`).digest('hex').slice(0, 24);
  return platform === 'win32'
    ? `\\\\.\\pipe\\agent-tool-center-${hash}`
    : path.join(projectRoot, '.cache', `atc-${hash}.sock`);
}

function validMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const keys = Object.keys(message);
  if (message.op === 'show_single') {
    return (keys.length === 5 || (keys.length === 6 && message.cleanupReceipt === true)) &&
      keys.every(key => ['op','threadId','instanceId','sequence','deadline','cleanupReceipt'].includes(key)) &&
      typeof message.threadId === 'string' && UUID.test(message.threadId) &&
      typeof message.instanceId === 'string' && UUID.test(message.instanceId) &&
      Number.isSafeInteger(message.sequence) && message.sequence > 0 &&
      Number.isSafeInteger(message.deadline) && message.deadline > Date.now() && message.deadline <= Date.now()+20000;
  }
  if (message.op === 'bridge') {
    return keys.includes('report') && validateBridgeReport(message.report) &&
      (keys.length === 2 || (keys.length === 3 && keys.includes('adoption') &&
        validAdoption(message.report, message.adoption)));
  }
  if (message.op === 'hook') {
    return keys.length === 2 && keys.includes('event') && validateHookEvent(message.event);
  }
  return keys.length === 1 && ['ping', 'display', 'display_confirmed', 'snapshot'].includes(message.op);
}

export function requestManager(message, { endpoint = endpointFor(root), timeoutMs = 500, signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sent = false;
    let data = Buffer.alloc(0);
    if (signal?.aborted) return reject(new Error('manager request cancelled'));
    const socket = net.createConnection(endpoint);
    const abort = () => {
      // Receipt-aware show_single keeps the duplex channel open for the owned
      // cleanup ACK. Legacy show_single retains its disconnect cancellation.
      if (message.op === 'show_single' && sent) {
        if (message.cleanupReceipt === true) socket.write('{"op":"show_single","cancel":true}\n');
        else socket.end();
      }
      else finish(new Error('manager request cancelled'));
    };
    signal?.addEventListener('abort', abort, {once:true});
    const timer = setTimeout(() => finish(new Error('manager unavailable')), timeoutMs);
    timer.unref();
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    socket.on('connect', () => {
      if (settled) return;
      socket.write(`${JSON.stringify(message)}\n`);sent = true;
    });
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length > MAX_RESPONSE) return finish(new Error('invalid response'));
      const newline = data.indexOf(10);
      if (newline < 0) return;
      try {
        if (newline !== data.length - 1) throw new Error();
        const response = JSON.parse(data.subarray(0, newline).toString('utf8'));
        if (!response || typeof response !== 'object' || Array.isArray(response) ||
          typeof response.ok !== 'boolean' ||
          (response.ok === false && response.error !== 'invalid request') ||
          (response.ok && message.op === 'snapshot' &&
            (!response.snapshot || response.snapshot.kind !== 'multi_chat'))) throw new Error();
        if (response.ok && message.op === 'show_single' &&
          (typeof response.shown !== 'boolean' || Object.keys(response).some(key=>!['ok','shown','cleanup'].includes(key)) ||
          (response.cleanup !== undefined && (response.shown || !['shared','no_owned','confirmed','unconfirmed'].includes(response.cleanup))))) throw new Error();
        if (message.op === 'display_confirmed' &&
          !(response.ok === false && Object.keys(response).length === 2 && response.error === 'invalid request') &&
          !(response.ok === true && Object.keys(response).length === 2 &&
            ['shown','unconfirmed','user_closed'].includes(response.display))) throw new Error();
        finish(null, response);
      } catch {
        finish(new Error('invalid response'));
      }
    });
    socket.on('error', () => finish(new Error('manager unavailable')));
    socket.on('end', () => finish(new Error('invalid response')));
  });
}

export function createManager({
  endpoint = endpointFor(root),
  rendererFactory = async (options) => {
    const { createNativeRenderer } = await import('./status-window.mjs');
    return createNativeRenderer(options);
  },
  clock = () => new Date(),
  lifecycleTimeoutMs = 20000,
  singleRendererFactory,
  singleWindowOptions = {},
} = {}) {
  if (!Number.isInteger(lifecycleTimeoutMs) || lifecycleTimeoutMs < 1 || lifecycleTimeoutMs > 20000)
    throw new Error('invalid lifecycle timeout');
  const state = createMultiChatState({ clock });
  const sockets = new Set();
  const singleWindows = new Map();
  // One latest card per instance. The bridge registry admits at most 64 instances.
  const adoptionCards = new Map();
  const adoptionKey = report => `${report.threadId}:${report.instanceId}`;
  const freshAdoption = (adoption, now) => {
    const age = now - Date.parse(adoption.updatedAt);
    return age >= 0 && age < ADOPTION_FRESH_MS;
  };

  function currentAdoption(threadId, instanceId) {
    const reports = state.activeBridgeReports(threadId);
    if (reports.length !== 1 || reports[0].instanceId !== instanceId || state.bridgeCapacityFull()) return null;
    const adoption = adoptionCards.get(adoptionKey(reports[0]));
    return adoption && freshAdoption(adoption, clock().getTime()) ? adoption.card : null;
  }

  function acceptBridgeMessage({report, adoption}) {
    const now = clock().getTime();
    for (const [key, item] of adoptionCards) {
      if (!freshAdoption(item, now)) adoptionCards.delete(key);
    }
    const key = adoptionKey(report);
    const previous = adoptionCards.get(key);
    if (adoption && (!freshAdoption(adoption, now) || (previous &&
        (adoption.revision < previous.revision || adoption.updatedAt < previous.updatedAt ||
          (adoption.revision === previous.revision &&
            (adoption.updatedAt !== previous.updatedAt || !sameAdoptionCard(previous.card, adoption.card))))))) return false;
    if (!state.acceptBridge(report)) return false;
    if (report.state === 'ended') adoptionCards.delete(key);
    else if (adoption) adoptionCards.set(key, adoption);
    return true;
  }
  let pendingShows = 0;
  let singleAllocation = Promise.resolve();
  let server;
  let renderer;
  let timer;
  let closing;
  let startup;
  let started = false;
  let closeRequested = false;
  let recovery;
  let cleanup = Promise.resolve();
  let cleanupFailed = false;
  let generation;
  let pendingDisplay;
  let userClosed = false;
  let launchConfirmation = false;
  let displayWaiters = 0;
  let persistentDisplay = false;
  let pendingDisplayAcks = 0;

  function cancelUnownedDisplay() {
    if (!displayWaiters && !pendingDisplayAcks && !persistentDisplay && !getDisplayStatus().available) {
      pendingDisplay?.controller.abort();
      if (pendingDisplay?.value) void reap(pendingDisplay);
    }
  }

  function bounded(operation, ms = lifecycleTimeoutMs) {
    let deadline;
    return Promise.race([operation, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('renderer deadline')), ms);
    })]).finally(() => clearTimeout(deadline));
  }

  function reap(entry) {
    if (!entry || entry.cleanup) return entry?.cleanup;
    entry.active = false;
    entry.controller.abort();
    if (renderer === entry) renderer = undefined;
    entry.cleanup = bounded(Promise.resolve().then(() => entry.value.close()),
      Math.min(lifecycleTimeoutMs, 3500)).then(result => {
      if (result?.cleanupFailed === false) entry.cleaned = true;
      else cleanupFailed = true;
    }, () => { cleanupFailed = true; });
    cleanup = Promise.all([cleanup, entry.cleanup]).then(() => {});
    return entry.cleanup;
  }

  function unavailable(entry) {
    if (!entry.active) return;
    void reap(entry);
  }

  function getDisplayStatus() {
    return { available: !!renderer?.active && renderer.confirmed === true && !closeRequested, cleanupFailed };
  }

  function render() {
    const entry = renderer;
    if (!entry?.active || entry.writing || closeRequested) return;
    try {
      const result = entry.value.write(state.displaySnapshot());
      if (result && typeof result.then === 'function') {
        entry.writing = true;
        void bounded(Promise.resolve(result), Math.min(lifecycleTimeoutMs, 3500))
          .catch(() => unavailable(entry)).finally(() => { entry.writing = false; });
      }
    } catch {
      unavailable(entry);
    }
  }

  async function showSingle(message, signal) {
    const reports = state.activeBridgeReports(message.threadId);
    // Sequence may have advanced after the acknowledged report. Routing hints
    // are never authorization; only the same still-active accepted instance counts.
    if (closeRequested || signal.aborted || !reports.some(report =>
      report.instanceId === message.instanceId && report.sequence >= message.sequence)) return {shown:false,cleanup:'no_owned'};
    const allocate = singleAllocation.then(async () => {
      const cancelled = () => closeRequested || signal.aborted || Date.now() >= message.deadline;
      if (cancelled()) return null;
      let entry = singleWindows.get(message.threadId);
      if (entry) { entry.waiters++; return entry; }
      const { createStatusWindowSession } = await import('./status-window.mjs');
      if (cancelled()) return null;
      if (singleWindows.size >= 16) {
        for (const [id, candidate] of singleWindows) {
          if (cancelled()) return null;
          if (candidate.waiters !== 0) continue;
          // Cleanup retains its ownership fence even when this caller stops
          // waiting. Never hold the shared queue for the next cleanup timeout.
          let timer, abort;
          const stopped = new Promise(resolve => {
            abort = () => resolve(null);
            signal.addEventListener('abort', abort, {once:true});
            timer = setTimeout(abort, Math.max(1, message.deadline-Date.now()));
          });
          let reclaimed;
          const receipt = candidate.reclaim ??= candidate.session.reclaim().then(result=>{
            if (result !== true) candidate.reclaim = undefined;
            if (result === true && candidate.waiters === 0 && singleWindows.get(id) === candidate)
              singleWindows.delete(id);
            return result;
          });
          try { reclaimed = await Promise.race([receipt, stopped]); }
          finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
          // A fired deadline stops the caller even if the wall clock still reads slightly early.
          if (reclaimed === null || cancelled()) return null;
          if (!reclaimed) continue;
          singleWindows.delete(id);
          break;
        }
        if (singleWindows.size >= 16) return null;
      }
      if (cancelled()) return null;
      entry = {waiters:1,session:createStatusWindowSession({...singleWindowOptions, threadId:message.threadId,
        desktopMode:true, now:clock, observeHost:false, hookObservation:true,
        bridgeCapacityFull:state.bridgeCapacityFull,
        currentAdoption:instanceId => currentAdoption(message.threadId, instanceId),
        ...(singleRendererFactory ? {rendererFactory:singleRendererFactory} : {}),
        requireCleanupConfirmation:true})};
      singleWindows.set(message.threadId,entry);
      return entry;
    });
    singleAllocation = allocate.then(()=>{},()=>{});
    const entry = await allocate;
    if (!entry) return {shown:false,cleanup:'no_owned'};
    try {
      const activeReports = state.activeBridgeReports(message.threadId);
      if (signal.aborted || closeRequested || !activeReports.some(report =>
        report.instanceId === message.instanceId && report.sequence >= message.sequence)) return {shown:false,cleanup:'no_owned'};
      for (const report of activeReports) entry.session.acceptBridge(report);
      entry.session.syncHookContext(state.hookContext(message.threadId));
      const adoptionInstanceId = activeReports.length === 1 ? message.instanceId : undefined;
      return await entry.session.showStatusWindow({signal, adoptionInstanceId});
    } finally { entry.waiters--; }
  }

  function ensureDisplay(persistent = true) {
    if (recovery) { if (persistent) persistentDisplay = true; return recovery; }
    if (renderer?.active || closeRequested) return Promise.resolve();
    if (persistent) persistentDisplay = true;
    const controller = new AbortController();
    const entry = { controller, active: true, value: null };
    pendingDisplay = entry;
    recovery = (async () => {
      await cleanup;
      if (cleanupFailed || closeRequested || controller.signal.aborted) return;
      // The old renderer owns close intent until cleanup has settled. Pending
      // recovery must not take that ownership away while waiting for cleanup.
      generation = entry;
      const began = Date.now();
      let creationSettled = false;
      const creation = Promise.resolve().then(() => rendererFactory({
        mode: 'multi_chat', signal: controller.signal,
        onClose: () => {
          if (entry.value) unavailable(entry);
          else { entry.active = false; controller.abort(); }
        },
        onUserClose: () => {
          if (generation === entry && !entry.cleaned) { userClosed = true; void close(); }
        },
      })).then(value => {
        entry.value = value;
        if (controller.signal.aborted || !entry.active || closeRequested) return reap(entry).then(() => null);
        return value;
      }).finally(() => { creationSettled = true; });
      try {
        const value = await bounded(creation);
        if (!value) return;
        if (value.shown !== undefined) {
          entry.confirmed = await bounded(Promise.resolve(value.shown),
            Math.max(1, lifecycleTimeoutMs - (Date.now() - began))) === true;
          if (!entry.confirmed) { await reap(entry); return; }
        }
        if (controller.signal.aborted || !entry.active || closeRequested) { await reap(entry); return; }
        renderer = entry;
        render();
      } catch {
        entry.active = false;
        controller.abort();
        // An unresolved factory may still own a child. Fence recreation until ownership is resolved.
        if (!entry.value && !creationSettled) cleanupFailed = true;
        else if (entry.value) await reap(entry);
      }
    })().finally(() => { recovery = undefined; pendingDisplay = undefined; persistentDisplay = false; });
    return recovery;
  }

  async function close() {
    if (closing) return closing;
    closeRequested = true;
    generation?.controller.abort();
    pendingDisplay?.controller.abort();
    closing = (async () => {
      if (startup) await startup.catch(() => {});
      clearInterval(timer);
      for (const socket of sockets) {
        if (userClosed && socket.confirming && !socket.writableEnded)
          socket.end('{"ok":true,"display":"user_closed"}\n', () => socket.destroy());
        else socket.destroy();
      }
      await singleAllocation;
      const singleCleanup = await Promise.allSettled([...singleWindows.values()].map(entry=>entry.session.close()));
      cleanupFailed ||= singleCleanup.some(result=>result.status==='rejected' || result.value?.cleanupFailed);
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      if (recovery) await recovery;
      if (renderer) await reap(renderer);
      await cleanup;
      return { cleanupFailed };
    })();
    return closing;
  }

  function connection(socket) {
    if (sockets.size >= 16) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let data = Buffer.alloc(0);
    let handled = false;
    let pendingShow = false;
    let allowCancellation = false;
    let cancellationData = '';
    let cancellationReceived = false;
    function cancelFrame(chunk) {
      if (!allowCancellation || cancellationReceived) {socket.destroy();return;}
      cancellationData += chunk.toString('utf8');
      if (Buffer.byteLength(cancellationData)>128) {socket.destroy();return;}
      if (!cancellationData.includes('\n')) return;
      try {
        const frame=JSON.parse(cancellationData.trimEnd());
        if (!cancellationData.endsWith('\n') || cancellationData.indexOf('\n')!==cancellationData.length-1 ||
          !frame || Array.isArray(frame) || Object.keys(frame).length!==2 || frame.op!=='show_single' || frame.cancel!==true) throw new Error();
        cancellationReceived=true;caller.abort();
      } catch {socket.destroy();}
    }
    let showDeadline;
    let routeTimer;
    const caller = new AbortController();
    socket.setTimeout(1000, () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(showDeadline);
      clearInterval(routeTimer);
      caller.abort();
      sockets.delete(socket);
    });
    socket.on('error', () => {});
    socket.on('end',()=>{
      caller.abort();
      if (!pendingShow) socket.destroy();
    });
    socket.on('data', async (chunk) => {
      if (handled) {if(pendingShow)cancelFrame(chunk);return;}
      data = Buffer.concat([data, chunk]);
      const newline = data.indexOf(10);
      if (data.length > MAX_FRAME) {
        handled = true;
        socket.end('{"ok":false,"error":"invalid request"}\n');
        return;
      }
      if (newline < 0) return;
      handled = true;
      let message;
      try { message = JSON.parse(data.subarray(0, newline).toString('utf8')); } catch {}
      const tail=data.subarray(newline+1);
      if (!validMessage(message) || (tail.length && !(message.op==='show_single' && message.cleanupReceipt===true))) {
        socket.end('{"ok":false,"error":"invalid request"}\n');
        return;
      }
      if (message.op === 'bridge') {
        const accepted = acceptBridgeMessage(message);
        if (accepted) {
          const session = singleWindows.get(message.report.threadId)?.session;
          session?.acceptBridge(message.report);
          if (message.report.state !== 'ended' && state.activeBridgeReports(message.report.threadId)
              .some(report => report.instanceId === message.report.instanceId))
            session?.syncHookContext(state.hookContext(message.report.threadId));
        }
        render();
        socket.end(`${JSON.stringify(accepted ? { ok: true } : { ok: false, error: 'invalid request' })}\n`);
        return;
      } else if (message.op === 'show_single') {
        if (pendingShows + displayWaiters >= MAX_PENDING_SHOWS) {
          socket.end(`${JSON.stringify({ok:true,shown:false,
            ...(message.cleanupReceipt ? {cleanup:'no_owned'} : {})})}\n`);
          return;
        }
        pendingShows++;
        try {
        pendingShow = true;
        allowCancellation = message.cleanupReceipt === true;
        if(tail.length)cancelFrame(tail);
        const remaining = message.deadline-Date.now();
        socket.setTimeout(0);
        showDeadline = setTimeout(()=>{caller.abort();socket.destroy();},Math.max(1,remaining));
        routeTimer = setInterval(()=>{
          if (!state.activeBridgeReports(message.threadId).some(report=>
            report.instanceId===message.instanceId && report.sequence>=message.sequence)) {
            caller.abort();
          }
        },50);
        let result;
        try { result = await showSingle(message,caller.signal); } catch { result = {shown:false,cleanup:'unconfirmed'}; }
        clearInterval(routeTimer);
        clearTimeout(showDeadline);
        // No await between this exact-instance freshness check and the reply.
        const valid = !caller.signal.aborted && Date.now() < message.deadline &&
          state.activeBridgeReports(message.threadId).some(report =>
            report.instanceId === message.instanceId && report.sequence >= message.sequence);
        if (!closeRequested && !socket.destroyed)
          socket.end(`${JSON.stringify({ok:true,shown:valid && result?.shown===true,
            ...(message.cleanupReceipt && (!valid || !result?.shown)
              ? {cleanup:result?.cleanup ?? (result?.shown ? 'shared' : 'unconfirmed')} : {})})}\n`);
        pendingShow = false;
        } finally { pendingShows--; }
        return;
      } else if (message.op === 'display_confirmed') {
        if (pendingShows + displayWaiters >= MAX_PENDING_SHOWS) {
          socket.end('{"ok":true,"display":"unconfirmed"}\n'); return;
        }
        displayWaiters++; socket.confirming = true;
        socket.setTimeout(0);
        let deadline;
        let abort;
        const stopped = new Promise(resolve => {
          abort = () => resolve();
          caller.signal.addEventListener('abort', abort, {once:true});
          deadline = setTimeout(abort, confirmationBudget(lifecycleTimeoutMs));
        });
        try {
          state.display();
          await Promise.race([ensureDisplay(false), stopped]);
          const display = userClosed ? 'user_closed' : getDisplayStatus().available ? 'shown' : 'unconfirmed';
          if (!socket.destroyed && !socket.writableEnded) socket.end(`${JSON.stringify({ok:true,display})}\n`);
        } finally {
          clearTimeout(deadline);
          caller.signal.removeEventListener('abort', abort);
          displayWaiters--;
          cancelUnownedDisplay();
        }
        return;
      } else if (message.op === 'hook') {
        const recorded = state.acceptRecorded(message.event);
        const tool = ['PreToolUse','PostToolUse'].includes(message.event.event);
        const toolRecorded = tool && state.acceptHookToolReceipt(message.event);
        if ((recorded || tool) &&
            state.activeBridgeReports(message.event.sessionId).length &&
            (!tool || state.hookToolInScope(message.event))) {
          const session = singleWindows.get(message.event.sessionId)?.session;
          session?.syncHookContext(state.hookContext(message.event.sessionId));
          if (!tool || toolRecorded) session?.acceptHook(message.event);
        }
        render();
      } else if (message.op === 'display') {
        state.display();
        // v1 acknowledges acceptance immediately, before any slow cleanup,
        // compile or Shown wait. A disconnected, unacknowledged request cannot
        // start recovery. Normal disconnect after acceptance is not cancellation.
        if (closeRequested || socket.destroyed) return;
        // Reserve ownership while delivery is pending; only a successful ACK
        // promotes it to persistent recovery. Normal peer EOF after ACK is valid.
        pendingDisplayAcks++;
        let ackSettled = false;
        const finishAck = error => {
          if (ackSettled) return;
          ackSettled = true;
          socket.removeListener('finish', delivered);
          socket.removeListener('close', disconnected);
          pendingDisplayAcks--;
          if (!error && !closeRequested) void ensureDisplay().then(render);
          else cancelUnownedDisplay();
        };
        // Writable finish is the same local delivery boundary as end's callback.
        // Close alone never establishes delivery; it only releases the reservation.
        const delivered = () => finishAck();
        const disconnected = () => finishAck(new Error('ACK not delivered'));
        socket.once('finish', delivered);
        socket.once('close', disconnected);
        socket.end('{"ok":true}\n', finishAck);
        return;
      }
      const response = message.op === 'snapshot'
        ? { ok: true, snapshot: state.snapshot() }
        : { ok: true };
      const encoded = `${JSON.stringify(response)}\n`;
      socket.end(Buffer.byteLength(encoded) <= MAX_RESPONSE
        ? encoded : '{"ok":false,"error":"invalid request"}\n');
    });
  }

  async function start({confirm = false} = {}) {
    if (typeof confirm !== 'boolean') throw new Error('invalid launch option');
    if (started || closeRequested) throw new Error('manager already started or closed');
    launchConfirmation = confirm;
    started = true;
    startup = startResources();
    return startup;
  }

  async function startResources() {
    const cache = path.join(root, '.cache');
    if (os.platform() !== 'win32' && path.dirname(path.resolve(endpoint)) === cache) {
      await mkdir(cache, { recursive: true });
    }
    if (closeRequested) throw new Error('manager closed');
    server = net.createServer({allowHalfOpen:true},connection);
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ path: endpoint, exclusive: true }, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      if (launchConfirmation) {
        const display = await confirmDisplay({endpoint, timeoutMs:Math.min(MAX_CONFIRMATION_TIMEOUT_MS, confirmationBudget(lifecycleTimeoutMs) + 500)});
        return { primary: false, display };
      }
      const response = await requestManager({op:'display'}, {endpoint});
      if (!response.ok) throw new Error('manager unavailable');
      return {primary:false};
    }
    server.on('error', () => void close());
    if (closeRequested) throw new Error('manager closed');
    try {
      await ensureDisplay();
      if (closeRequested) return { primary: true, ...(launchConfirmation ? {display:userClosed ? 'user_closed' : 'unconfirmed'} : {}) };
      render();
      timer = setInterval(render, 1000);
      timer.unref();
      return { primary: true, ...(launchConfirmation ? {display:getDisplayStatus().available ? 'shown' : 'unconfirmed'} : {}) };
    } catch (error) {
      void close();
      throw error;
    }
  }

  return { start, close, snapshot: state.snapshot, displaySnapshot: state.displaySnapshot, getDisplayStatus };
}

// Only an explicit old-protocol rejection permits a single legacy request.
export async function confirmDisplay({endpoint, timeoutMs = MAX_CONFIRMATION_TIMEOUT_MS, request = requestManager} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CONFIRMATION_TIMEOUT_MS) throw new Error('invalid confirmation timeout');
  // Explicit caller deadlines are never expanded, including legacy fallback.
  const deadline = performance.now() + timeoutMs;
  try {
    const result = await request({op:'display_confirmed'}, {endpoint, timeoutMs});
    if (result && !Array.isArray(result) && Object.keys(result).length === 2 &&
      result.ok === true && ['shown','unconfirmed','user_closed'].includes(result.display)) return result.display;
    if (result.ok === false && result.error === 'invalid request' && Object.keys(result).length === 2) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining > 0) await request({op:'display'}, {endpoint,timeoutMs:remaining});
    }
  } catch {}
  return 'unconfirmed';
}

if (typeof process !== 'undefined' && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const manager = createManager();
  const hasSupervisor = typeof process.send === 'function';
  let reported = false;
  let reporting = false;
  if (process.send) process.once('disconnect', () => {
    // A delivered message can disconnect the supervisor before its send callback.
    // The pending callback owns that decision; an earlier disconnect still cancels.
    if (!reported && !reporting) void manager.close();
  });
  const report = display => {
    // Standalone launches never had a supervisor channel to deliver to.
    // A supervisor that disconnected before delivery still requires cleanup.
    if (!hasSupervisor) return;
    if (!process.connected) { void manager.close(); return; }
    reporting = true;
    const complete = error => {
      reporting = false;
      reported = !error;
      // Display confirmation is independent of the resident IPC service.
      // A delivered unconfirmed report must not disconnect existing bridges.
      if (error) void manager.close();
      if (process.connected) process.disconnect();
    };
    try { process.send({display}, complete); }
    catch (error) { complete(error); }
  };
  manager.start({confirm:true}).then(result => {
    report(result.display);
  }).catch(() => {
    report('unconfirmed');
    process.exitCode = 1;
  });
}
