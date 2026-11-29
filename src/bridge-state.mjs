// Local self-reported display evidence only. Never use this data for authorization.
export const BRIDGE_FRESH_MS = 15000;
const RETAIN_MS = 300000;
const REPLAY_RETAIN_MS = 1800000;
const MAX_REPLAY_RECORDS = 256;
const MAX_THREADS = 16;
const MAX_INSTANCES = 64;
const MAX_CHAT_INSTANCES = 16;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fields = ['threadId', 'instanceId', 'sequence', 'startedAt', 'sentAt', 'state',
  'lastConfirmedAt', 'referenceState', 'lastReferenceAt'];
const uuid = value => typeof value === 'string' && value.length === 36 && UUID.test(value);
const iso = value => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export function validateBridgeReport(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length ||
      Object.keys(value).some(key => !fields.includes(key))) return false;
  return uuid(value.threadId) && uuid(value.instanceId) &&
    Number.isSafeInteger(value.sequence) && value.sequence > 0 &&
    iso(value.startedAt) && iso(value.sentAt) && value.startedAt <= value.sentAt &&
    ['responsive', 'unverified', 'ended'].includes(value.state) &&
    ['verified', 'unverified'].includes(value.referenceState) &&
    [value.lastConfirmedAt, value.lastReferenceAt].every(at =>
      at === null || (iso(at) && at >= value.startedAt && at <= value.sentAt)) &&
    (value.state !== 'responsive' || value.lastConfirmedAt !== null) &&
    (value.referenceState !== 'verified' || value.lastReferenceAt !== null) &&
    (value.state !== 'ended' || value.referenceState === 'unverified');
}

export function createBridgeState({ clock = () => new Date() } = {}) {
  const records = new Map();
  const replay = new Map();
  let pressureUntil = -Infinity;
  const fresh = (at, now) => at !== null && now >= Date.parse(at) && now - Date.parse(at) < BRIDGE_FRESH_MS;
  function cleanup(now) {
    for (const [key, record] of records) {
      if (now - record.receivedAt >= RETAIN_MS) {
        records.delete(key);
      }
    }
    for (const [key, record] of replay) {
      if (now - record.receivedAt >= REPLAY_RETAIN_MS) replay.delete(key);
    }
  }
  function remember(key, report, now) {
    const record = { report: structuredClone(report), receivedAt: now };
    // shortcut: 30-minute/256-identity memory loses fences on expiry, eviction or restart; use durable authenticated tracking if longer or stronger isolation is required.
    replay.delete(key);
    replay.set(key, record);
    while (replay.size > MAX_REPLAY_RECORDS) replay.delete(replay.keys().next().value);
    return record;
  }
  function accept(report) {
    if (!validateBridgeReport(report)) return false;
    const now = clock().getTime();
    cleanup(now);
    if (Date.parse(report.sentAt) > now || now - Date.parse(report.sentAt) >= BRIDGE_FRESH_MS) return false;
    const key = `${report.threadId}:${report.instanceId}`;
    const previous = replay.get(key) ?? records.get(key);
    if (previous && (previous.report.state === 'ended' ||
        previous.report.startedAt !== report.startedAt || previous.report.sequence >= report.sequence ||
        previous.report.sentAt > report.sentAt ||
        (previous.report.lastConfirmedAt !== null && (report.lastConfirmedAt === null ||
          report.lastConfirmedAt < previous.report.lastConfirmedAt)) ||
        (previous.report.lastReferenceAt !== null && (report.lastReferenceAt === null ||
          report.lastReferenceAt < previous.report.lastReferenceAt)))) return false;
    if (!records.has(key)) {
      const threads = new Set([...records.values()].map(item => item.report.threadId));
      const instances = [...records.values()].filter(item => item.report.threadId === report.threadId).length;
      if (instances >= MAX_CHAT_INSTANCES || records.size >= MAX_INSTANCES ||
          (!threads.has(report.threadId) && threads.size >= MAX_THREADS)) {
        // Do not silently discard a competing instance and leave a healthy winner.
        pressureUntil = Math.max(pressureUntil, Date.parse(report.sentAt) + BRIDGE_FRESH_MS);
        remember(key, report, now);
        return false;
      }
    }
    records.set(key, remember(key, report, now));
    return true;
  }
  function snapshot() {
    const now = clock().getTime();
    cleanup(now);
    const groups = new Map();
    for (const { report } of records.values()) {
      if (!groups.has(report.threadId)) groups.set(report.threadId, []);
      groups.get(report.threadId).push(report);
    }
    return [...groups].map(([threadId, reports]) => {
      const active = reports.filter(item => item.state !== 'ended' && fresh(item.sentAt, now));
      const single = active.length === 1 ? active[0] : null;
      const latest = key => reports.map(item => item[key]).filter(Boolean).sort().at(-1) ?? null;
      const state = active.length > 1 ? 'multiple' : single
        ? (now < pressureUntil || single.state !== 'responsive' || !fresh(single.lastConfirmedAt, now)
          ? 'unverified' : 'responsive')
        : reports.every(item => item.state === 'ended') ? 'ended' : 'unverified';
      return { threadId, instanceCount: active.length, state,
        lastConfirmedAt: single?.lastConfirmedAt ?? latest('lastConfirmedAt'),
        referenceState: single && now >= pressureUntil && single.referenceState === 'verified' &&
          fresh(single.lastReferenceAt, now) ? 'verified' : 'unverified',
        lastReferenceAt: single?.lastReferenceAt ?? latest('lastReferenceAt') };
    });
  }
  function activeReports(threadId) {
    const now = clock().getTime();
    cleanup(now);
    return [...records.values()].map(item => item.report).filter(report =>
      report.threadId === threadId && report.state !== 'ended' && fresh(report.sentAt, now))
      .map(report => structuredClone(report));
  }
  return { accept, snapshot, activeReports, capacityFull: () => clock().getTime() < pressureUntil };
}

export function currentReferenceVerified(threadId, session) {
  try {
    const current = globalThis.nodeRepl?.requestMeta?.threadId;
    return typeof current === 'string' && current.length === 36 &&
      UUID.test(current.toLowerCase()) && current.toLowerCase() === threadId &&
      globalThis.atcDesktop === session;
  } catch { return false; }
}
