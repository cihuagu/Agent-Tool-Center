const ID = /^[a-z][a-z0-9_]{1,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[\p{L}\p{N} ._()\-]{1,80}$/u;
const EVIDENCE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|call_[A-Za-z0-9_-]{6,100})$/i;
const REASONS = {
  running: ["none"],
  waiting: ["awaiting_tool", "awaiting_user", "permission_required", "dependency_unavailable", "tool_error"],
  cancelled: ["user_cancelled"]
};
const QUALITY = ["not_assessed", "meets_requirement", "does_not_meet"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const label = value => matches(NAME, value) && value.trim() === value;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const iso = value => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value));
const time = value => iso(value) ? new Date(value).toISOString() : null;

// Shared projection. The in-memory bridge keeps routing context for validation
// and exports just the current display fields, with no display history.
export function createAdoptionProjection({
  received = () => new Date().toISOString(), append = () => {}, remember, hasSeen
} = {}) {
  const comparisons = new Map();
  const selections = new Map();
  const seen = new Set();
  let current = null;
  const rememberLocal = key => {
    if (seen.has(key)) return false;
    seen.add(key);
    while (seen.size > 400) seen.delete(seen.values().next().value);
    return true;
  };
  remember ??= rememberLocal;
  hasSeen ??= key => seen.has(key);

  function select(selection, comparison) {
    if (!object(selection) || !matches(UUID, selection.selectionId) ||
        selection.comparisonId !== comparison.comparisonId ||
        !integer(selection.catalogRevision) ||
        selection.catalogRevision !== comparison.catalogRevision ||
        !comparison.candidates.some(candidate =>
          candidate.candidateId === selection.candidateId &&
          candidate.capabilityId === selection.capabilityId)) return false;
    if (!remember(`selection:${selection.selectionId}`)) return true;
    const candidate = comparison.candidates.find(item =>
      item.candidateId === selection.candidateId &&
      item.capabilityId === selection.capabilityId);
    const previous = current?.comparisonId === comparison.comparisonId ? current : null;
    const card = {
      comparisonId: comparison.comparisonId,
      selectionId: selection.selectionId,
      taskLabel: comparison.taskType,
      selectedCapabilityId: selection.capabilityId,
      selectedCapabilityName: candidate.name,
      actualCapabilityId: null,
      actualCapabilityName: null,
      state: "selected", reason: "unknown", verification: "agent_reported",
      startedAt: null, endedAt: null, cancelledAt: null,
      quality: "not_assessed", matchesSelection: null,
      switchFrom: previous?.selectedCapabilityId ?? null,
      switchFromName: previous?.selectedCapabilityName ?? null
    };
    selections.set(selection.selectionId, card);
    while (selections.size > 50) selections.delete(selections.keys().next().value);
    current = card;
    append({
      source: "agent_reported", state: "selected", capabilityId: selection.capabilityId,
      comparisonId: comparison.comparisonId, selectionId: selection.selectionId,
      receivedAt: received()
    });
    return true;
  }

  function accept(toolName, response) {
    if (!object(response) || response.isError !== false ||
        !object(response.structuredContent) ||
        response.structuredContent.controlLevel !== "advice_only") return;
    const data = response.structuredContent;
    if (toolName === "compare_capabilities") {
      if (!matches(UUID, data.comparisonId) || !matches(ID, data.taskType) ||
          !integer(data.catalogRevision) || !["ready", "needs_check", "needs_selection"].includes(data.status) ||
          !Array.isArray(data.candidates) || data.candidates.length < 1 ||
          data.candidates.length > 4 || !data.candidates.every(item =>
            object(item) && matches(UUID, item.candidateId) &&
            matches(ID, item.capabilityId) && label(item.name))) return;
      const pending = data.status === "needs_selection";
      if (pending && (data.mode !== "manual" || data.selection !== null ||
          data.candidates.filter(item =>
            item.fit === "direct" && item.availability === "ready").length < 2)) return;
      if (hasSeen(`comparison:${data.comparisonId}`)) return;
      const comparison = {
        comparisonId: data.comparisonId, catalogRevision: data.catalogRevision,
        taskType: data.taskType,
        candidates: data.candidates.map(item => ({
          candidateId: item.candidateId, capabilityId: item.capabilityId, name: item.name
        }))
      };
      if (data.status === "ready" && !select(data.selection, comparison)) return;
      if (data.status === "needs_check" || pending) {
        if (data.selection !== null) return;
        current = {
          comparisonId: data.comparisonId, selectionId: null, taskLabel: data.taskType,
          selectedCapabilityId: null, actualCapabilityId: null,
          selectedCapabilityName: null, actualCapabilityName: null,
          state: pending ? "waiting" : "needs_check",
          reason: pending ? "awaiting_user" : "unknown", verification: "agent_reported",
          startedAt: null, endedAt: null, cancelledAt: null, quality: "not_assessed",
          matchesSelection: null, switchFrom: null, switchFromName: null
        };
        append({
          source: "agent_reported", state: current.state, reason: current.reason, capabilityId: null,
          comparisonId: data.comparisonId, receivedAt: received()
        });
      }
      remember(`comparison:${data.comparisonId}`);
      comparisons.set(data.comparisonId, comparison);
      while (comparisons.size > 20) {
        const oldest = comparisons.keys().next().value;
        comparisons.delete(oldest);
        for (const [id, card] of selections) {
          if (card.comparisonId === oldest) selections.delete(id);
        }
      }
    } else if (toolName === "select_capability") {
      const comparison = comparisons.get(data.selection?.comparisonId);
      if (comparison) select(data.selection, comparison);
    } else if (toolName === "report_task_status") {
      const record = data.taskStatus;
      if (!object(record) || record.verification !== "agent_reported" ||
          !matches(UUID, record.statusId) || !iso(record.recordedAt) ||
          typeof record.state !== "string" || !Object.hasOwn(REASONS, record.state) ||
          !REASONS[record.state].includes(record.reason) ||
          (Object.hasOwn(record, "taskLabel") && !label(record.taskLabel))) return;
      const card = selections.get(record.selectionId);
      const comparison = comparisons.get(card?.comparisonId);
      if (!card || record.comparisonId !== card.comparisonId ||
          record.catalogRevision !== comparison?.catalogRevision ||
          record.capabilityId !== card.selectedCapabilityId ||
          !remember(`status:${record.statusId}`)) return;
      const at = received();
      append({
        source: "agent_reported", state: record.state, reason: record.reason,
        capabilityId: record.capabilityId, selectionId: record.selectionId,
        comparisonId: card.comparisonId, statusId: record.statusId,
        recordedAt: time(record.recordedAt), receivedAt: at
      });
      if (card.endedAt || ["succeeded", "failed", "not_run", "cancelled"].includes(card.state)) return;
      card.state = record.state;
      card.reason = record.reason;
      if (record.taskLabel) card.taskLabel = record.taskLabel;
      if (record.state === "running" && !card.startedAt) card.startedAt = time(record.recordedAt);
      if (record.state === "cancelled") {
        card.cancelledAt = at;
        if (card.startedAt && !card.endedAt) card.endedAt = at;
      }
    } else if (toolName === "report_capability_use") {
      const record = data.report;
      if (Object.hasOwn(data, "feedback")) {
        const feedback = data.feedback;
        const card = selections.get(feedback?.selectionId);
        if (!card || !matches(UUID, feedback.reportId) || card.reportId !== feedback.reportId ||
            feedback.verification !== "agent_reported_user_feedback" ||
            !["meets_requirement", "does_not_meet"].includes(feedback.verdict) ||
            !["succeeded", "failed"].includes(card.state) || card.userVerdict !== undefined) return;
        card.userVerdict = feedback.verdict;
        append({
          source: "agent_reported", state: "user_feedback", userVerdict: feedback.verdict,
          selectionId: card.selectionId, reportId: card.reportId, capabilityId: card.actualCapabilityId,
          receivedAt: received()
        });
        return;
      }
      if (!object(record) || record.verification !== "agent_reported" ||
          !matches(UUID, record.reportId) ||
          !["succeeded", "failed", "not_run"].includes(record.outcome) ||
          !QUALITY.includes(record.quality) ||
          (record.outcome === "not_run"
            ? record.actualCapabilityId !== null || Object.hasOwn(record, "evidenceCallId")
            : !matches(ID, record.actualCapabilityId)) ||
          (Object.hasOwn(record, "evidenceCallId") && !matches(EVIDENCE, record.evidenceCallId))) return;
      const card = selections.get(record.selectionId);
      const comparison = comparisons.get(card?.comparisonId);
      const expectedMatch = record.outcome === "not_run"
        ? null : record.actualCapabilityId === card?.selectedCapabilityId;
      if (!card || record.catalogRevision !== comparison?.catalogRevision ||
          record.selectedCapabilityId !== card.selectedCapabilityId ||
          record.matchesSelection !== expectedMatch ||
          !remember(`report:${record.reportId}`)) return;
      const at = received();
      append({
        source: "agent_reported", state: record.outcome,
        capabilityId: record.actualCapabilityId, selectionId: record.selectionId,
        comparisonId: card.comparisonId, reportId: record.reportId,
        quality: record.quality, matchesSelection: expectedMatch, receivedAt: at,
        ...(record.evidenceCallId ? { evidenceCallId: record.evidenceCallId } : {})
      });
      card.state = record.outcome;
      card.reason = "unknown";
      card.actualCapabilityId = record.actualCapabilityId;
      card.actualCapabilityName = record.outcome === "not_run" ? null
        : comparison.candidates.find(item =>
          item.capabilityId === record.actualCapabilityId)?.name ?? record.actualCapabilityId;
      card.quality = record.quality;
      card.reportId = record.reportId;
      card.matchesSelection = expectedMatch;
      if (card.startedAt && !card.endedAt) card.endedAt = at;
    }
  }

  return { accept, current: () => current };
}

export const ADOPTION_FRESH_MS = 300000;
const displayFields = [
  'taskLabel', 'selectedCapabilityId', 'selectedCapabilityName', 'actualCapabilityId',
  'actualCapabilityName', 'state', 'reason', 'quality', 'matchesSelection'
];
const pendingStates = ['selected', 'needs_check'];
const exact = (value, fields) => object(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

export function adoptionDisplayCard(current) {
  if (!current) return null;
  const card = Object.fromEntries(displayFields.map(key => [key, current[key]]));
  if (current.userVerdict !== undefined) card.userVerdict = current.userVerdict;
  return card;
}

export function sameAdoptionCard(left, right) {
  return !!left && !!right && left.userVerdict === right.userVerdict && displayFields.every(key => left[key] === right[key]);
}

export function validAdoption(report, adoption) {
  if (!exact(adoption, ['updatedAt', 'revision', 'card']) ||
      !Number.isSafeInteger(adoption.revision) || adoption.revision < 1 ||
      !iso(adoption.updatedAt) || time(adoption.updatedAt) !== adoption.updatedAt ||
      adoption.updatedAt < report.startedAt || adoption.updatedAt > report.sentAt ||
      Date.parse(report.sentAt) - Date.parse(adoption.updatedAt) >= ADOPTION_FRESH_MS ||
      report.state === 'ended') return false;
  const {card} = adoption;
  const hasVerdict = object(card) && Object.hasOwn(card, 'userVerdict');
  if (!exact(card, hasVerdict ? [...displayFields, 'userVerdict'] : displayFields) ||
      !label(card.taskLabel) || !QUALITY.includes(card.quality)) return false;
  if (hasVerdict && (!['succeeded', 'failed'].includes(card.state) ||
      !['meets_requirement', 'does_not_meet'].includes(card.userVerdict))) return false;
  for (const prefix of ['selected', 'actual']) {
    const id = card[prefix + 'CapabilityId'];
    const name = card[prefix + 'CapabilityName'];
    if (id === null ? name !== null : !matches(ID, id) || !label(name)) return false;
  }
  const {state, reason, actualCapabilityId, selectedCapabilityId, matchesSelection} = card;
  if (typeof state !== 'string') return false;
  if (state === 'succeeded' || state === 'failed') {
    return reason === 'unknown' && actualCapabilityId !== null && selectedCapabilityId !== null &&
      matchesSelection === (actualCapabilityId === selectedCapabilityId);
  }
  if (actualCapabilityId !== null || matchesSelection !== null) return false;
  if (state === 'not_run') return reason === 'unknown' && selectedCapabilityId !== null;
  if (card.quality !== 'not_assessed') return false;
  if (pendingStates.includes(state)) return reason === 'unknown' && (selectedCapabilityId !== null) === (state === 'selected');
  return Object.hasOwn(REASONS, state) && REASONS[state].includes(reason) &&
    (selectedCapabilityId !== null || (state === 'waiting' && reason === 'awaiting_user'));
}
