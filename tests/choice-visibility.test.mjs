import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityAdvisor } from "../src/capability-advisor.mjs";

const readyCandidates = [
  { capabilityId: "local_cli", availability: "ready" },
  { capabilityId: "remote_desktop_commander", availability: "ready" }
];

function fixture() {
  const advisor = createCapabilityAdvisor();
  function call(name, args) {
    const result = advisor.dispatch({ name, arguments: args });
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.controlLevel, "advice_only");
    return result.structuredContent;
  }
  return {
    call,
    compare: (candidates = readyCandidates, mode = "auto") =>
      call("compare_capabilities", { taskType: "file_read", candidates, mode }),
    select: (comparison, reason) => call("select_capability", {
      comparisonId: comparison.comparisonId,
      candidateId: comparison.candidates[1].candidateId,
      reason
    }).selection
  };
}

test("a named XLSX sheet requires a sheet reader even if a plain text reader is ready and preferred", () => {
  const { call } = fixture();
  const textReader = { capabilityId: "aaa_text_reader", availability: "ready" };
  call("refresh_capabilities", { capabilities: [{
    ...textReader, name: "文本读取器", kind: "cli", sourceId: "text_reader", taskTypes: ["file_read"],
    execution: { type: "local_cli", id: "text_reader" }, priority: 0
  }] });
  const args = { taskType: "file_read", candidates: [textReader, readyCandidates[0],
    { ...readyCandidates[1], availability: "unavailable" }] };
  assert.equal(call("compare_capabilities", args).selection.capabilityId, textReader.capabilityId);
  const required = { ...args, requiredTaskTypes: ["xlsx_sheet_read"] };
  const result = call("compare_capabilities", required);
  assert.equal(result.selection?.capabilityId, "local_cli");
  const candidate = id => result.candidates.find(item => item.capabilityId === id);
  assert.deepEqual(candidate(textReader.capabilityId).missingTaskTypes, required.requiredTaskTypes);
  assert.equal(candidate("remote_desktop_commander").fit, "direct");
  assert.equal(candidate("remote_desktop_commander").availability, "unavailable");
  const unchecked = call("compare_capabilities", { ...required, candidates: [
    textReader, { ...readyCandidates[0], availability: "not_checked" }, args.candidates[2]
  ] });
  assert.equal(unchecked.status, "needs_check");
  assert.equal(unchecked.selection, null);
});

test("automatic decisions name the entry and distinguish priority from a tie", () => {
  const { call, compare } = fixture();
  const priority = compare();
  assert.match(priority.selection.explanation, /^采用「本地 CLI」。.*目录优先值/u);
  assert.doesNotMatch(priority.selection.explanation, /尚未核验|唯一/u);

  call("refresh_capabilities", { capabilities: [{
    capabilityId: "aaa_reader", name: "备用读取器", kind: "plugin", sourceId: "aaa_reader",
    taskTypes: ["file_read"], availability: "ready",
    execution: { type: "host_tool", id: "aaa_reader" }, priority: 0
  }] });
  const tie = compare([readyCandidates[0], { capabilityId: "aaa_reader", availability: "ready" }]);
  assert.match(tie.selection.explanation, /^采用「备用读取器」。.*优先值相同.*ASCII/u);
});

test("fallback names the only direct ready entry for either alternate availability", () => {
  const { compare } = fixture();
  for (const availability of ["unavailable", "not_checked"]) {
    const result = compare([{ ...readyCandidates[0], availability }, readyCandidates[1]], "recommend");
    assert.match(result.selection.explanation, /^采用「Remote Desktop Commander」。.*自报就绪/u);
    if (availability === "not_checked") {
      assert.match(result.selection.explanation, /「本地 CLI」仍待核验/u);
      assert.doesNotMatch(result.selection.explanation, /唯一/u);
    } else {
      assert.match(result.selection.explanation, /唯一/u);
      assert.doesNotMatch(result.selection.explanation, /仍待核验/u);
    }
    assert.equal(result.candidates[0].availability, availability);
  }
});

test("pending manual and needs_check issue no selected decision", () => {
  const { compare } = fixture();
  const manual = compare(readyCandidates, "manual");
  const unchecked = compare(readyCandidates.map(candidate => ({ ...candidate, availability: "not_checked" })));
  for (const [result, status] of [[manual, "needs_selection"], [unchecked, "needs_check"]]) {
    assert.equal(result.status, status);
    assert.equal(result.selection, null);
    assert.doesNotMatch(result.explanation, /采用「/u);
  }
});

test("manual choice and changed candidates carry the actual selection reason", () => {
  const { compare, select } = fixture();
  const manual = select(compare(readyCandidates, "manual"), "user_requested");
  assert.equal(manual.selectionSource, "agent_reported_user_request");
  assert.match(manual.explanation, /^采用「Remote Desktop Commander」。.*手动选择/u);

  const comparison = compare();
  const requested = select(comparison, "user_requested");
  assert.notEqual(requested.capabilityId, comparison.selection.capabilityId);
  assert.match(requested.explanation, /^采用「Remote Desktop Commander」。.*按你的要求换选/u);
  assert.match(select(compare(), "agent_auto").explanation,
    /^采用「Remote Desktop Commander」。.*Agent 换选/u);
  assert.doesNotMatch(select(comparison, "agent_auto").explanation, /换选/u);
});

test("only a failed adoption reminds the host to announce even a fallback probe", () => {
  const { call, compare } = fixture();
  for (const outcome of ["failed", "succeeded", "not_run"]) {
    const { selection } = compare();
    const { report } = call("report_capability_use", {
      selectionId: selection.selectionId, outcome,
      actualCapabilityId: outcome === "not_run" ? null : selection.capabilityId
    });
    assert.equal(/首次调用备用入口前.*列目录/u.test(report.explanation), outcome === "failed");
  }
});

test("comparison coverage counts matching entries and names missing alternatives in the decision", () => {
  const { compare } = fixture();
  for (const mode of ["auto", "recommend", "manual"]) {
    const partial = compare([readyCandidates[0], { capabilityId: "computer_use", availability: "ready" }], mode);
    assert.deepEqual(partial.coverage, {
      matchingCount: 2, comparedMatchingCount: 1, omittedCapabilityIds: ["remote_desktop_commander"]
    });
    assert.equal(partial.selection.capabilityId, "local_cli");
    assert.match(partial.selection.explanation, /本次提交.*唯一.*另有 1 项同类入口未纳入/u);
  }
  const complete = compare(readyCandidates, "manual");
  assert.deepEqual(complete.coverage, { matchingCount: 2, comparedMatchingCount: 2, omittedCapabilityIds: [] });
  assert.equal(complete.status, "needs_selection");
});

test("four-candidate limit leaves instruction-only catalog matches visible but unselected", () => {
  const { call, compare, select } = fixture();
  const extra = ["reader_z", "reader_a"].map(id => ({
    capabilityId: id, name: id, kind: "plugin", sourceId: id, taskTypes: ["file_read"],
    availability: "ready", execution: { type: "host_tool", id }
  }));
  call("refresh_capabilities", { capabilities: [...extra, {
    capabilityId: "read_guide", name: "读取指南", kind: "skill", sourceId: "guide", taskTypes: ["file_read"],
    availability: "not_checked", execution: { type: "instruction_only" }
  }] });
  const partial = compare([...readyCandidates, ...extra.map(({ capabilityId, availability }) => ({ capabilityId, availability }))], "manual");
  assert.deepEqual(partial.coverage, { matchingCount: 5, comparedMatchingCount: 4, omittedCapabilityIds: ["read_guide"] });
  assert.match(partial.explanation, /另有 1 项同类入口未纳入/u);
  assert.match(select(partial, "user_requested").explanation, /另有 1 项同类入口未纳入/u);
  const noMatch = call("compare_capabilities", { taskType: "other_task", candidates: readyCandidates });
  assert.deepEqual(noMatch.coverage, { matchingCount: 0, comparedMatchingCount: 0, omittedCapabilityIds: [] });
  assert.equal(noMatch.status, "needs_check");
});

test("empty task category explains how to check host capabilities without mistaking an empty page for a missing category", () => {
  const { call } = fixture();
  const missing = call("list_capabilities", { taskType: "absent_task" });
  assert.equal(missing.total, 0);
  assert.match(missing.explanation, /当前会话目录.*宿主.*完整.*快照/u);
  const laterPage = call("list_capabilities", { taskType: "file_read", offset: 8 });
  assert.ok(laterPage.total > 0);
  assert.deepEqual(laterPage.capabilities, []);
  assert.equal(laterPage.explanation, undefined);
});

test("a matching default reader does not imply host alternatives have been inventoried", () => {
  const { call, compare, select } = fixture();
  const list = () => call("list_capabilities", { taskType: "file_read" });
  const first = list();
  assert.ok(first.total > 0);
  assert.equal(first.externalSnapshotReceived, false);
  assert.match(first.explanation, /宿主.*完整.*快照/u);
  const before = compare();
  assert.equal(before.coverage.omittedCapabilityIds.length, 0);
  assert.equal(before.externalSnapshotReceived, false);
  assert.match(before.selection.explanation, /仅含默认目录/u);

  const noop = call("refresh_capabilities", { capabilities: [] });
  assert.equal(noop.changed, false);
  assert.equal(list().catalogRevision, first.catalogRevision);
  assert.equal(list().externalSnapshotReceived, true);
  const after = compare();
  assert.equal(after.externalSnapshotReceived, true);
  assert.doesNotMatch(after.selection.explanation, /仅含默认目录/u);
  assert.equal(select(before, "user_requested").capabilityId, "remote_desktop_commander");
  assert.equal(list().explanation, undefined);
  assert.equal(fixture().call("list_capabilities", {}).externalSnapshotReceived, false);
});

test("a newly verified external reader gets a specific recovery instruction before selection", () => {
  const advisor = createCapabilityAdvisor();
  const run = (name, args) => advisor.dispatch({ name, arguments: args });
  const reader = { capabilityId: "sheet_reader", name: "Workbook Reader", kind: "plugin",
    sourceId: "sheet_reader", taskTypes: ["file_read", "xlsx_sheet_read"], availability: "not_checked",
    execution: { type: "host_tool", id: "sheet_reader" } };
  const refresh = availability => run("refresh_capabilities", { capabilities: [{ ...reader, availability }] });
  const compare = () => run("compare_capabilities", { taskType: "file_read", requiredTaskTypes: ["xlsx_sheet_read"],
    candidates: [{ capabilityId: reader.capabilityId, availability: "ready" }] });
  assert.equal(refresh("not_checked").isError, false);
  const rejected = compare();
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.status, 400);
  assert.match(rejected.structuredContent.error, /availability.*refresh_capabilities.*完整.*重新比较/u);
  assert.equal(rejected.structuredContent.selection, undefined);
  assert.equal(refresh("ready").isError, false);
  assert.equal(compare().structuredContent.selection.capabilityId, reader.capabilityId);
});

test("requested deliverables govern automatic, recommended and manual choices, including reselection", () => {
  const advisor = createCapabilityAdvisor();
  const run = (name, args) => advisor.dispatch({ name, arguments: args });
  const requiredTaskTypes = ["offline_html", "interactive_prototype", "png_export"];
  const author = {
    capabilityId: "web_author", name: "原型制作", kind: "plugin", sourceId: "web_author",
    taskTypes: ["ui_design", ...requiredTaskTypes], availability: "ready",
    execution: { type: "host_tool", id: "web_author" }, priority: 10
  };
  const image = { ...author, capabilityId: "image_only", name: "静态出图",
    execution: { type: "host_tool", id: "image_only" }, taskTypes: ["ui_design", "png_export"], priority: 0 };
  assert.equal(run("refresh_capabilities", { capabilities: [image, author] }).isError, false);
  const candidates = [image, author].map(({ capabilityId, availability }) => ({ capabilityId, availability }));
  const args = { taskType: "ui_design", candidates };
  assert.equal(run("compare_capabilities", args).structuredContent.selection.capabilityId, image.capabilityId);
  for (const mode of ["auto", "recommend", "manual"]) {
    const reply = run("compare_capabilities", { ...args, requiredTaskTypes, mode });
    assert.equal(reply.isError, false);
    const result = reply.structuredContent;
    assert.equal(result.selection.capabilityId, author.capabilityId);
    assert.deepEqual(result.requiredTaskTypes, requiredTaskTypes);
    assert.deepEqual(result.candidates[0].missingTaskTypes, ["offline_html", "interactive_prototype"]);
    assert.deepEqual(result.candidates[1].missingTaskTypes, []);
    assert.match(result.selection.explanation, /offline_html.*interactive_prototype.*png_export/u);
    for (const reason of ["user_requested", "agent_auto"]) {
      const rejected = run("select_capability", { comparisonId: result.comparisonId,
        candidateId: result.candidates[0].candidateId, reason });
      assert.equal(rejected.structuredContent.status, 422);
    }
  }
  const manual = run("compare_capabilities", { ...args, mode: "manual", requiredTaskTypes: ["png_export"] });
  assert.equal(manual.structuredContent.status, "needs_selection");
  const none = run("compare_capabilities", { ...args, requiredTaskTypes: ["other_output"] });
  assert.equal(none.structuredContent.status, "needs_check");
  assert.equal(none.structuredContent.selection, null);
  for (const invalid of [[], "png_export", ["Contains text"], ["png_export", "png_export"], ["ui_design"], Array(8).fill("aa")]) {
    assert.equal(run("compare_capabilities", { ...args, requiredTaskTypes: invalid }).isError, true);
  }
});

test("a new session lists the local prototype route without asserting renderer readiness", () => {
  const { call } = fixture();
  const { capabilities, explanation } = call("list_capabilities", { taskType: "ui_design" });
  assert.match(explanation, /核验.*空白/u);
  assert.match(explanation, /普通聊天.*选择.*之后.*列.*目录.*读取.*素材/u);
  const local = capabilities.find(item => item.capabilityId === "local_cli");
  assert.ok(local);
  assert.equal(local.availability, "not_checked");
  const requiredTaskTypes = ["offline_html", "interactive_prototype", "png_export"];
  for (const tag of requiredTaskTypes) assert.ok(local.taskTypes.includes(tag));
  const result = call("compare_capabilities", { taskType: "ui_design", requiredTaskTypes,
    candidates: [{ capabilityId: local.capabilityId, availability: local.availability }] });
  assert.equal(result.status, "needs_check");
});

test("selection names only unchecked direct alternatives, including after an explicit selection", () => {
  const { call, compare } = fixture();
  const compared = compare([readyCandidates[0],
    {capabilityId: "remote_desktop_commander", availability: "not_checked"},
    {capabilityId: "computer_use", availability: "not_checked"}]);
  const confirmed = call("select_capability", {comparisonId: compared.comparisonId,
    candidateId: compared.selection.candidateId, reason: "agent_auto"}).selection;
  for (const result of [compared, compared.selection, confirmed]) {
    assert.match(result.explanation, /「Remote Desktop Commander」仍待核验/u);
    assert.doesNotMatch(result.explanation, /Computer Use|唯一/u);
  }
});
