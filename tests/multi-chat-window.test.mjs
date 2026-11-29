import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMultiChatState, normalizeHookInput } from "../src/multi-chat-state.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const rendererSource = path.join(project, "src", "status-window.mjs");
const multiSource = path.join(project, "src", "MultiChatWindow.cs");
const sessionId = "12345678-1234-1234-1234-123456789abc";
const turnId = "abcdefab-1234-1234-1234-123456789abc";
const at = "2026-11-11T12:34:56.000Z";
const frameLimit = 256 * 1024;

function snapshot() {
  return {
    kind: "multi_chat",
    version: 1,
    generatedAt: at,
    displayRequest: 0,
    sessions: [{
      sessionId,
      project: "测试项目",
      status: "tool_running",
      turnId,
      source: "hook",
      lastSeen: at,
      toolName: "server.tool:read",
      toolUseId: "call_123",
      history: [{
        event: "PostToolUse",
        at,
        toolName: "server.tool:read",
        toolUseId: "call_123"
      }]
    }],
    capacity: { maxSessions: 16, full: false }
  };
}

async function compilerPath() {
  const root = process.env.SystemRoot;
  assert.ok(root && path.isAbsolute(root), "SystemRoot must be an absolute path");
  for (const framework of ["Framework64", "Framework"]) {
    const candidate = path.join(root, "Microsoft.NET", framework, "v4.0.30319", "csc.exe");
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the fixed framework fallback.
    }
  }
  assert.fail("The system C# compiler was not found");
}

function paddedFrame(value, bytes) {
  const json = JSON.stringify(value);
  const padding = bytes - Buffer.byteLength(json, "utf8") - 1;
  assert.ok(padding >= 0);
  return json + " ".repeat(padding);
}

test("invalid renderer modes reject before native setup", async () => {
  const { createNativeRenderer } = await import("../src/status-window.mjs");
  assert.equal(typeof createNativeRenderer, "function");
  for (const mode of ["", "other", "../MultiChatWindow.cs", null, 1, {}, []]) {
    await assert.rejects(
      async () => createNativeRenderer({ onClose() {}, mode }),
      error => error instanceof Error && error.message !== "STATUS_WINDOW_UNAVAILABLE",
      `invalid mode ${JSON.stringify(mode)} must be rejected before platform setup`
    );
  }
});

test("renderer declares fixed sources and bounded UTF-8 frames", async () => {
  const source = await readFile(rendererSource, "utf8");
  assert.match(source, /single_chat/);
  assert.match(source, /multi_chat/);
  assert.match(source, /AgentStatusWindow\.cs/);
  assert.match(source, /MultiChatWindow\.cs/);
  assert.match(source, /(?:100\s*\*\s*1024|102400)/);
  assert.match(source, /(?:256\s*\*\s*1024|262144)/);
  assert.match(source, /Buffer\.byteLength\s*\(/);
  assert.match(source, /STATUS_WINDOW_SNAPSHOT_LIMIT/);
});

test("multi-chat source includes the required honest Chinese labels", async () => {
  const source = await readFile(multiSource, "utf8");
  for (const label of ["等待聊天事件", "请确认 Codex Hooks 已加载并通过审核", "本机 Hook 元数据自报", "不作为身份认证或权限依据"]) {
    assert.ok(source.includes(label), `missing UI label: ${label}`);
  }
  assert.ok(!source.includes("全局 Hooks 尚未接入"));
});

test("hook input rejects Unicode control characters in project names", () => {
  for (const control of ["\u0000", "\u001f", "\u007f", "\u0085", "\u009f"]) {
    assert.equal(normalizeHookInput({
      session_id: sessionId,
      cwd: `project${control}name`,
      hook_event_name: "SessionStart"
    }, () => new Date(at)), null, `control U+${control.charCodeAt(0).toString(16)}`);
  }
});

test("C# parser compiles and rejects invalid snapshots without opening a window", {
  skip: process.platform !== "win32" ? "requires the Windows system C# compiler" : false
}, async () => {
  const compiler = await compilerPath();
  const cache = path.join(project, ".cache");
  await mkdir(cache, { recursive: true });
  const resolvedProject = await realpath(project);
  const resolvedCache = await realpath(cache);
  assert.equal(path.relative(resolvedProject, resolvedCache), ".cache");
  const directory = await mkdtemp(path.join(resolvedCache, "multi-chat-test-"));
  const resolvedDirectory = await realpath(directory);
  const relative = path.relative(resolvedCache, resolvedDirectory);
  assert.ok(/^multi-chat-test-[^\\/]+$/.test(relative));

  try {
    const probe = path.join(resolvedDirectory, "Probe.cs");
    const executable = path.join(resolvedDirectory, "Probe.exe");
    await writeFile(probe, [
      "using System;",
      "using System.Text;",
      "internal static class Probe",
      "{",
      "    private static void Main()",
      "    {",
      "        Console.InputEncoding = new UTF8Encoding(false, true);",
      "        string line;",
      "        while ((line = Console.ReadLine()) != null)",
      "        {",
      "            try { Console.WriteLine(MultiChatWindow.ParseSnapshot(line) == null ? \"0\" : \"1\"); }",
      "            catch { Console.WriteLine(\"exception\"); }",
      "        }",
      "    }",
      "}"
    ].join("\n"), "utf8");
    const compile = spawnSync(compiler, [
      "/nologo", "/target:exe", "/codepage:65001", "/main:Probe",
      "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
      "/reference:System.Web.Extensions.dll", `/out:${executable}`, multiSource, probe
    ], { encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.equal(compile.status, 0, compile.error?.message ?? `${compile.stdout}\n${compile.stderr}`);

    const cases = [];
    const add = (name, value, accepted) => cases.push({ name, line: JSON.stringify(value), accepted });
    const changed = (name, edit) => {
      const value = snapshot();
      edit(value);
      add(name, value, false);
    };

    add("valid snapshot", snapshot(), true);
    // SIMULATED render inputs; these are not real bridge observations.
    const bridge = { threadId: sessionId, instanceCount: 1, state: "responsive",
      lastConfirmedAt: at, referenceState: "unverified", lastReferenceAt: null };
    const v2 = { ...snapshot(), version: 2, bridges: [bridge] };
    for (const flag of [null, 0, 1, "true", [], {}])
      add("reject nonboolean bridge capacity " + JSON.stringify(flag), { ...v2, bridgeCapacityFull: flag }, false);
    add("reject v1 bridge capacity", { ...snapshot(), bridgeCapacityFull: true }, false);
    add("reject v2 extra property", { ...v2, bridgeCapacityFull: false, unexpected: true }, false);
    for (const flag of [false, true])
      add("accept v2 bridge capacity " + flag, { ...v2, bridgeCapacityFull: flag }, true);
    add("SIMULATED valid v2", v2, true);
    add("SIMULATED bridge-only no Hook", { ...v2, sessions: [] }, true);
    for (const state of ["responsive", "unverified", "ended", "unknown", "multiple"])
      add(`SIMULATED state ${state}`, { ...v2, bridges: [{ ...bridge, state }] }, true);
    const bad = (name, bridges) => add(`SIMULATED reject ${name}`, { ...v2, bridges }, false);
    for (const patch of [{ state: "connected" }, { referenceState: "responsive" },
      { lastConfirmedAt: "2026-02-30T12:00:00Z" }, { lastReferenceAt: "yesterday" },
      { instanceCount: 17 }, { instanceCount: -1 }, { instanceCount: 1.5 },
      { instanceCount: "1" }, { threadId: "invalid" }, { extra: "malicious" },
      { lastConfirmedAt: "x".repeat(frameLimit) }]) bad(JSON.stringify(patch).slice(0, 80), [{ ...bridge, ...patch }]);
    bad("missing key", [{ ...bridge, lastReferenceAt: undefined }]);
    bad("null entry", [null]);
    bad("duplicate IDs", [bridge, { ...bridge, threadId: sessionId.toUpperCase() }]);
    bad("array bound", Array.from({ length: 17 }, (_, i) => ({ ...bridge,
      threadId: `12345678-1234-1234-1234-${String(i).padStart(12, "0")}` })));

    const longProject = " []😀@ " + "a".repeat(53);
    assert.equal(longProject.length, 60);
    for (const projectName of ["[]", "😀", "@", " leading and trailing ", longProject]) {
      const clock = () => new Date(at);
      const state = createMultiChatState({ clock });
      for (const eventName of ["UserPromptSubmit", "PreToolUse"]) {
        const event = normalizeHookInput({
          session_id: sessionId,
          cwd: `/parent/${projectName}`,
          hook_event_name: eventName,
          turn_id: turnId,
          tool_name: "mcp/server.tool:read",
          tool_use_id: "call_123"
        }, clock);
        assert.ok(event, `normalize ${JSON.stringify(projectName)} ${eventName}`);
        assert.equal(state.accept(event), true);
      }
      const produced = state.snapshot();
      assert.equal(produced.sessions[0].project, projectName);
      assert.equal(produced.sessions[0].toolName, "mcp/server.tool:read");
      assert.equal(produced.sessions[0].history[1].toolName, "mcp/server.tool:read");
      add(`producer snapshot ${JSON.stringify(projectName)}`, produced, true);
    }
    for (const projectName of [" ", "a".repeat(60), "😀".repeat(30)]) {
      const value = snapshot();
      value.sessions[0].project = projectName;
      add(`valid project ${JSON.stringify(projectName)}`, value, true);
    }
    for (const toolName of ["a/b", "_", "a" + "/".repeat(127)]) {
      const value = snapshot();
      value.sessions[0].toolName = toolName;
      value.sessions[0].history[0].toolName = toolName;
      add(`valid tool ${toolName}`, value, true);
    }
    const empty = snapshot();
    empty.sessions = [];
    add("empty sessions", empty, true);
    const maximum = snapshot();
    maximum.displayRequest = Number.MAX_SAFE_INTEGER;
    maximum.sessions = Array.from({ length: 16 }, (_, index) => ({
      ...snapshot().sessions[0],
      sessionId: `12345678-1234-1234-1234-${String(index).padStart(12, "0")}`,
      history: Array.from({ length: 20 }, () => ({ ...snapshot().sessions[0].history[0] }))
    }));
    maximum.capacity.full = true;
    add("maximum sessions and history", maximum, true);
    for (const status of ["connected", "running", "tool_running", "waiting", "idle", "interrupted", "ended", "unknown"]) {
      const value = snapshot();
      value.sessions[0].status = status;
      value.sessions[0].turnId = null;
      value.sessions[0].toolName = null;
      value.sessions[0].toolUseId = null;
      add(`status ${status}`, value, true);
    }
    for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "Interrupt", "SessionEnd"]) {
      const value = snapshot();
      value.sessions[0].history[0].event = event;
      value.sessions[0].history[0].toolName = null;
      value.sessions[0].history[0].toolUseId = null;
      add(`event ${event}`, value, true);
    }

    changed("wrong kind", value => { value.kind = "single_chat"; });
    changed("wrong version", value => { value.version = 2; });
    changed("invalid generated time", value => { value.generatedAt = "not-a-date"; });
    changed("negative display request", value => { value.displayRequest = -1; });
    changed("fractional display request", value => { value.displayRequest = 1.5; });
    changed("unsafe display request", value => { value.displayRequest = 9007199254740992; });
    changed("too many sessions", value => { value.sessions = Array.from({ length: 17 }, () => value.sessions[0]); });
    changed("too much history", value => { value.sessions[0].history = Array.from({ length: 21 }, () => value.sessions[0].history[0]); });
    changed("wrong source", value => { value.sessions[0].source = "agent"; });
    changed("invalid session UUID", value => { value.sessions[0].sessionId = "session-1"; });
    changed("invalid turn UUID", value => { value.sessions[0].turnId = "turn-1"; });
    changed("unknown status", value => { value.sessions[0].status = "succeeded"; });
    changed("unknown event", value => { value.sessions[0].history[0].event = "succeeded"; });
    changed("invalid session time", value => { value.sessions[0].lastSeen = "yesterday"; });
    changed("invalid history time", value => { value.sessions[0].history[0].at = "yesterday"; });
    changed("project path", value => { value.sessions[0].project = "C:\\private\\project"; });
    changed("project forward slash", value => { value.sessions[0].project = "private/project"; });
    changed("empty project", value => { value.sessions[0].project = ""; });
    changed("project dot", value => { value.sessions[0].project = "."; });
    changed("project dotdot", value => { value.sessions[0].project = ".."; });
    changed("project control", value => { value.sessions[0].project = "project\nname"; });
    changed("project Unicode control", value => { value.sessions[0].project = "project\u0085name"; });
    changed("project too long", value => { value.sessions[0].project = "a".repeat(61); });
    changed("project too long in UTF-16 units", value => { value.sessions[0].project = "😀".repeat(30) + "a"; });
    changed("invalid tool name", value => { value.sessions[0].toolName = "tool name"; });
    changed("tool control", value => { value.sessions[0].toolName = "tool\nname"; });
    changed("invalid first tool character", value => { value.sessions[0].toolName = "/tool"; });
    changed("tool name too long", value => { value.sessions[0].toolName = "a".repeat(129); });
    changed("invalid tool use ID", value => { value.sessions[0].toolUseId = "call\nid"; });
    changed("tool use ID too long", value => { value.sessions[0].toolUseId = "a".repeat(161); });
    changed("invalid history tool name", value => { value.sessions[0].history[0].toolName = "../tool"; });
    changed("invalid history tool use ID", value => { value.sessions[0].history[0].toolUseId = "call id"; });
    changed("wrong capacity", value => { value.capacity.maxSessions = 17; });
    changed("invalid capacity flag", value => { value.capacity.full = "false"; });
    cases.push({ name: "malformed JSON", line: "{", accepted: false });
    cases.push({ name: "exact UTF-8 frame limit", line: paddedFrame(snapshot(), frameLimit), accepted: true });
    cases.push({ name: "over UTF-8 frame limit", line: paddedFrame(snapshot(), frameLimit + 1), accepted: false });

    const run = spawnSync(executable, [], {
      input: cases.map(item => item.line).join("\n") + "\n",
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024
    });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    const results = run.stdout.trim().split(/\r?\n/);
    assert.equal(results.length, cases.length, run.stdout);
    for (let index = 0; index < cases.length; index++) {
      assert.equal(results[index], cases[index].accepted ? "1" : "0", cases[index].name);
    }
  } finally {
    const currentDirectory = await realpath(directory);
    assert.equal(currentDirectory, resolvedDirectory);
    assert.ok(/^multi-chat-test-[^\\/]+$/.test(path.relative(resolvedCache, currentDirectory)));
    await rm(currentDirectory, { recursive: true, force: true });
  }
});

test("multi-chat startup layout survives tile and tab minimize/restore", { skip: process.platform !== "win32", timeout: 90000 }, async () => {
  const { spawn } = await import("node:child_process");
  const cache = path.join(project, ".cache");
  await mkdir(cache, { recursive: true });
  const owned = await mkdtemp(path.join(cache, "startup-layout-"));
  const ownedReal = await realpath(owned);
  try {
    const base = snapshot();
    const empty = { ...base, sessions: [] };
    const four = { ...base, sessions: Array.from({ length: 4 }, (_, i) => ({
      ...base.sessions[0],
      sessionId: `12345678-1234-1234-1234-${String(i + 1).padStart(12, "0")}`,
      project: "TEST SIMULATED " + i
    })) };
    const snapshotsPath = path.join(owned, "snapshots.json");
    const probePath = path.join(owned, "StartupLayoutProbe.cs");
    const executable = path.join(owned, "StartupLayoutProbe.exe");
    await writeFile(snapshotsPath, JSON.stringify([empty, four, { ...four, sessions: four.sessions.map((session, i) => ({ ...session, project: "TEST SIMULATED refreshed " + i, status: "idle" })) }]), "utf8");
    await writeFile(probePath, String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
internal static class StartupLayoutProbe {
  static readonly BindingFlags Flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
  static readonly List<object> Stages = new List<object>();
  static readonly List<string> Failures = new List<string>();
  [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
  struct NativeRect { public int Left, Top, Right, Bottom; }
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  static extern bool GetClientRect(IntPtr handle, out NativeRect rect);
  static Rectangle VisibleArea(Control control) {
    Rectangle visible = control.RectangleToScreen(control.ClientRectangle);
    for (Control ancestor = control.Parent; ancestor != null; ancestor = ancestor.Parent)
      visible.Intersect(ancestor.RectangleToScreen(ancestor.ClientRectangle));
    return visible;
  }
  static void Reveal(ScrollableControl card, Control target) {
    card.ScrollControlIntoView(target); Pump();
    var host = card.Parent as ScrollableControl;
    if (!(host is FlowLayoutPanel)) return;
    host.ScrollControlIntoView(card); Pump();
    int contentY = host.PointToClient(target.PointToScreen(Point.Empty)).Y - host.AutoScrollPosition.Y;
    host.AutoScrollPosition = new Point(0, Math.Max(0, contentY)); Pump();
  }
  static void ScrollEvidence(ScrollableControl host, string stage) {
    NativeRect native;
    Check(GetClientRect(host.Handle, out native) && native.Right == host.ClientSize.Width &&
      native.Bottom == host.ClientSize.Height, stage + ":native-client-agrees");
    int contentBottom = host.Controls.Cast<Control>().Max(c => c.Bottom - host.AutoScrollPosition.Y);
    Check(contentBottom <= host.ClientSize.Height || contentBottom <= host.VerticalScroll.Maximum + 1,
      stage + ":scroll-range-covers-cards:" + contentBottom + "/" + host.VerticalScroll.Maximum);
    Stages.Add(new { stage, scroll = host.AutoScrollPosition.ToString(),
      display = host.DisplayRectangle.ToString(), client = host.ClientRectangle.ToString(),
      maximum = host.VerticalScroll.Maximum, largeChange = host.VerticalScroll.LargeChange,
      children = host.Controls.Cast<Control>().Select(c => new { bounds = c.Bounds.ToString(),
        screen = c.PointToScreen(Point.Empty).ToString() }).ToArray() });
  }
  static void Check(bool ok, string name) { if (!ok) Failures.Add(name); }
  static void Pump() {
    var until = DateTime.UtcNow.AddMilliseconds(120);
    do { Application.DoEvents(); Thread.Sleep(5); } while (DateTime.UtcNow < until);
  }
  static IEnumerable<Control> Descendants(Control root) {
    foreach (Control child in root.Controls) {
      yield return child;
      foreach (var nested in Descendants(child)) yield return nested;
    }
  }
  static void Capture(string stage, Control header, Control content) {
    Stages.Add(new { stage, header = header.Height,
      content = new[] { content.Left, content.Top, content.Width, content.Height } });
  }
  static void Usable(Control root, string name) {
    Check(root.Visible && root.Width > 0 && root.Height > 0, name + ":area");
    var text = Descendants(root).FirstOrDefault(c => c.Visible && !String.IsNullOrWhiteSpace(c.Text));
    Check(text != null && text.ClientSize.Width > 0 && text.ClientSize.Height >= text.Font.Height,
      name + ":text");
  }
  // Business ranges come from the input newline, never from display-line numbers.
  static bool BusinessTextVisible(TextBox text, string stage, int onlyPart = -1) {
    string[] lines = text.Text.Split(new string[] { "\r\n" }, StringSplitOptions.None);
    int[] starts = new int[lines.Length];
    int[] ends = new int[lines.Length];
    for (int part = 0; part < lines.Length; part++) {
      starts[part] = part == 0 ? 0 : ends[part - 1] + 2;
      ends[part] = starts[part] + lines[part].Length;
    }
    bool all = text.Visible && text.IsHandleCreated;
    NativeRect native;
    bool clientAgrees = GetClientRect(text.Handle, out native) &&
      native.Right == text.ClientSize.Width && native.Bottom == text.ClientSize.Height;
    all &= clientAgrees;
    for (int part = 0; part < lines.Length; part++) {
      bool readable = ends[part] > starts[part] && clientAgrees;
      int rejected = -1;
      for (int index = starts[part]; index < ends[part]; index++) {
        Point glyph = text.GetPositionFromCharIndex(index);
        Point next = text.GetPositionFromCharIndex(index + 1);
        int width = next.Y == glyph.Y && next.X > glyph.X ? next.X - glyph.X :
          TextRenderer.MeasureText(text.Text[index].ToString(), text.Font, Size.Empty,
            TextFormatFlags.NoPadding).Width;
        var area = new Rectangle(glyph.X, glyph.Y, Math.Max(1, width), text.Font.Height);
        if (!text.ClientRectangle.Contains(area) || !VisibleArea(text).Contains(text.RectangleToScreen(area))) {
          readable = false;
          if (rejected < 0) rejected = index;
        }
      }
      Stages.Add(new { stage, businessPart = part, start = starts[part], endExclusive = ends[part],
        firstPhysicalLine = text.GetLineFromCharIndex(starts[part]),
        lastPhysicalLine = text.GetLineFromCharIndex(ends[part] - 1),
        firstPosition = text.GetPositionFromCharIndex(starts[part]).ToString(),
        lastPosition = text.GetPositionFromCharIndex(ends[part] - 1).ToString(),
        client = text.ClientRectangle.ToString(), clipped = VisibleArea(text).ToString(), readable, rejected });
      if (onlyPart < 0 || onlyPart == part) all &= readable;
    }
    return all;
  }
  static void WrappedNegativeControl() {
    using (var fixture = new Form())
    using (var text = new TextBox()) {
      fixture.Text = "TEST SIMULATED wrap negative control";
      fixture.ClientSize = new Size(480, 240);
      text.Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold);
      text.Multiline = true; text.WordWrap = true; text.BorderStyle = BorderStyle.None;
      text.ScrollBars = ScrollBars.None; text.ReadOnly = true;
      text.Text = String.Concat(Enumerable.Repeat("SIMULATED 建议工具：测试工具；", 12)) +
        "\r\n实际采用：SIMULATED 第二业务段";
      text.Bounds = new Rectangle(10, 10, 300, 200);
      fixture.Controls.Add(text); fixture.Show(); Pump();
      int second = text.Text.IndexOf('\n') + 1;
      // Query the real edit control; do not infer wrapping from font or width.
      for (int width = 300; text.GetLineFromCharIndex(second) < 2 && width >= 60; width -= 20) {
        text.Width = width; Pump();
      }
      int line0 = text.GetFirstCharIndexFromLine(0);
      int line1 = text.GetFirstCharIndexFromLine(1);
      int line2 = text.GetFirstCharIndexFromLine(2);
      Check(line0 == 0 && line1 > 0 && line1 < second - 2 && line2 > line1 &&
        text.GetLineFromCharIndex(second) >= 2, "negative:measured-first-business-wrap");
      text.ClientSize = new Size(text.ClientSize.Width, text.GetPositionFromCharIndex(line2).Y);
      Pump();
      bool oldPassed = text.Lines.Length == 2;
      for (int line = 0; line < 2; line++) {
        int index = text.GetFirstCharIndexFromLine(line);
        Point glyph = text.GetPositionFromCharIndex(index);
        oldPassed &= index >= 0 && text.ClientRectangle.Contains(glyph) &&
          glyph.Y + text.Font.Height <= text.ClientSize.Height &&
          VisibleArea(text).Contains(text.RectangleToScreen(new Rectangle(glyph.X, glyph.Y, 1, text.Font.Height)));
      }
      bool newPassed = BusinessTextVisible(text, "negative:wrapped-two-physical-lines");
      bool secondPassed = BusinessTextVisible(text, "negative:second-business-only", 1);
      Stages.Add(new { stage = "negative:old-missed-new-rejected", oldPassed, newPassed, secondPassed,
        line0, line1, line2, second, secondPhysicalLine = text.GetLineFromCharIndex(second),
        line0Position = text.GetPositionFromCharIndex(line0).ToString(),
        line1Position = text.GetPositionFromCharIndex(line1).ToString(),
        line2Position = text.GetPositionFromCharIndex(line2).ToString() });
      Check(oldPassed && !newPassed && !secondPassed, "negative:old-check-misses-second-business-clipping-new-rejects");
      fixture.Close();
    }
  }
  static void OverviewGeometry(ScrollableControl card, string stage) {
    var heading = card.Controls["heading"];
    var overview = (TextBox)card.Controls["toolOverview"];
    var summary = card.Controls["summary"];
    var badge = card.Controls["hookBadge"];
    var identity = card.Controls["sessionIdentity"];
    Reveal(card, overview);
    Stages.Add(new { stage, heading = heading.Bounds.ToString(),
      overview = overview.Bounds.ToString(), summary = summary.Bounds.ToString() });
    Check(heading.Bottom <= badge.Top && badge.Bottom <= overview.Top && overview.Bottom <= summary.Top &&
      !heading.Bounds.IntersectsWith(overview.Bounds) && !overview.Bounds.IntersectsWith(summary.Bounds) &&
      !heading.Bounds.IntersectsWith(summary.Bounds), stage + ":heading-overview-summary-order");
    Check(overview.Visible && overview.IsHandleCreated, stage + ":overview-shown");
    Check(overview.Text == "server.tool:read", stage + ":actual-fixture-tool");
    Check(identity.Text.Length == 12 && !identity.Bounds.IntersectsWith(badge.Bounds) &&
      identity.Bottom <= overview.Top && !identity.Font.Bold, stage + ":secondary-session-id");
    Check(badge.Text.StartsWith("Hook · "), stage + ":Hook-state-badge");
    for (int line = 0; line < overview.Lines.Length; line++) {
      int index = overview.GetFirstCharIndexFromLine(line);
      Point glyph = overview.GetPositionFromCharIndex(index);
      Check(index >= 0 && overview.ClientRectangle.Contains(glyph) &&
        glyph.Y + overview.Font.Height <= overview.ClientSize.Height,
        stage + ":line-" + line + "-glyph-fits:" + glyph + "/" + overview.ClientSize);
      Rectangle lineArea = overview.RectangleToScreen(new Rectangle(glyph.X, glyph.Y,
        1, overview.Font.Height));
      Check(VisibleArea(overview).Contains(lineArea),
        stage + ":line-" + line + "-actually-visible:" + VisibleArea(overview));
    }
    Check(BusinessTextVisible(overview, stage), stage + ":every-tool-glyph-readable");
    card.ScrollControlIntoView(summary); Pump();
    var tileHost = card.Parent as ScrollableControl;
    if (tileHost is FlowLayoutPanel) {
      ScrollEvidence(tileHost, stage + ":before-scroll");
      tileHost.ScrollControlIntoView(card); Pump();
      // FlowLayoutPanel scrolls direct children; target the summary's content coordinate
      // explicitly when a card extends beyond the viewport.
      int targetY = tileHost.PointToClient(summary.PointToScreen(Point.Empty)).Y - tileHost.AutoScrollPosition.Y;
      tileHost.AutoScrollPosition = new Point(0, Math.Max(0, targetY)); Pump();
      ScrollEvidence(tileHost, stage + ":after-scroll:target=" + targetY);
    }
    Rectangle visible = summary.RectangleToScreen(summary.ClientRectangle);
    for (Control ancestor = summary.Parent; ancestor != null; ancestor = ancestor.Parent)
      visible.Intersect(ancestor.RectangleToScreen(ancestor.ClientRectangle));
    Check(summary.Visible && visible.Width > 0 && visible.Height >= summary.Font.Height,
      stage + ":summary-reachable:" + visible + ":card=" + card.Bounds + ":host=" + (tileHost == null ? "none" : tileHost.Bounds + ":scroll=" + tileHost.AutoScrollPosition + ":display=" + tileHost.DisplayRectangle));
  }
  static void AllOverviews(Form form, ComboBox selector, ListBox list, Panel details, Control tiles, RadioButton tileMode, string stage) {
    var tabMode = Descendants(form).OfType<RadioButton>().First(r => r != tileMode);
    tileMode.Checked = true; Pump();
    if (tiles.Controls.Count == 4 && form.Width == 600) {
      ((ScrollableControl)tiles).AutoScrollPosition = Point.Empty; Pump();
      Check(VisibleArea(tiles.Controls[3].Controls["toolOverview"]).IsEmpty,
        stage + ":negative-control-last-overview-clipped-before-scroll");
    }
    for (int i = 0; i < tiles.Controls.Count; i++) {
      ((ScrollableControl)tiles).ScrollControlIntoView(tiles.Controls[i]); Pump();
      OverviewGeometry((ScrollableControl)tiles.Controls[i], stage + ":tile-" + i);
    }
    tabMode.Checked = true; Pump();
    for (int i = 0; i < selector.Items.Count; i++) {
      if (list.Visible) list.SelectedIndex = i;
      else selector.SelectedIndex = i;
      Pump();
      OverviewGeometry((ScrollableControl)details.Controls[i], stage + ":tab-" + i);
    }
    tileMode.Checked = true; Pump();
  }
  static void Restore(Form form, Control header, Control content, int height, Rectangle bounds, string stage) {
    form.WindowState = FormWindowState.Minimized; Pump();
    form.WindowState = FormWindowState.Normal; Pump();
    Capture(stage, header, content);
    Check(header.Height == height && content.Bounds == bounds, stage + ":geometry");
  }
  [STAThread] static int Main(string[] args) {
    Form form = null;
    try {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      WrappedNegativeControl();
      if (Failures.Count != 0) throw new InvalidOperationException("negative control failed before normal paths");
      var type = Assembly.GetExecutingAssembly().GetTypes().Single(t => t.Name == "MultiChatWindow");
      var ctor = type.GetConstructors(Flags).OrderBy(c => c.GetParameters().Length).First();
      var values = ctor.GetParameters().Select(p => p.ParameterType == typeof(string)
        ? (object)args[0] : p.HasDefaultValue ? p.DefaultValue
        : p.ParameterType.IsValueType ? Activator.CreateInstance(p.ParameterType) : null).ToArray();
      form = (Form)ctor.Invoke(values);
      form.Text = "TEST SIMULATED";
      form.TopMost=false;
      var selector = (ComboBox)type.GetField("sessionSelector", Flags).GetValue(form);
      var list = (ListBox)type.GetField("sessionList", Flags).GetValue(form);
      var details = (Panel)type.GetField("activeDetail", Flags).GetValue(form);
      var tiles = (Control)type.GetField("tiles", Flags).GetValue(form);
      var tileMode = type.GetField("tileMode", Flags);
      var content = tiles.Parent;
      var header = form.Controls.OfType<FlowLayoutPanel>().Single(c => c.Dock == DockStyle.Top);
      var parse = type.GetMethod("ParseSnapshot", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
      var queue = type.GetMethod("QueueSnapshot", Flags);
      var input = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(args[0])) as object[];
      form.Show(); Pump();
      Capture("show", header, content);
      Check(header.Dock == DockStyle.Top && content != null, "structure");
      for (int i = 0; i < input.Length; i++) {
        var parsed = parse.Invoke(null, new object[] { new JavaScriptSerializer().Serialize(input[i]) });
        Check(parsed != null, "parse:" + i);
        if (parsed == null) throw new InvalidOperationException("null snapshot");
        queue.Invoke(form, new[] { parsed }); Pump();
        Capture(i == 0 ? "empty" : "first4", header, content);
        if (i == 0) Check(tiles.Controls.Count == 0 && selector.Items.Count == 0, "empty:counts");
        else {
          AllOverviews(form, selector, list, details, tiles, (RadioButton)tileMode.GetValue(form), "fixture-" + i + ":initial");
          foreach (Size size in new Size[] { new Size(600, 420), new Size(1000, 800), new Size(600, 420) }) {
            form.Size = size; Pump();
            AllOverviews(form, selector, list, details, tiles, (RadioButton)tileMode.GetValue(form), "fixture-" + i + ":" + size);
          }
        }
      }
      Check(tiles.Controls.Count == 4 && selector.Items.Count == 4, "first4:counts");
      Check(((RadioButton)tileMode.GetValue(form)).Checked, "first4:tileMode");
      if (tiles.Controls.Count > 0) Usable(tiles.Controls[0], "tile");
      int height = header.Height;
      Rectangle bounds = content.Bounds;
      Restore(form, header, content, height, bounds, "tilesRestore");
      var otherRadio = Descendants(form).OfType<RadioButton>().First(r => !r.Checked);
      otherRadio.Checked = true; Pump();
      Capture("tabs", header, content);
      Check(!((RadioButton)tileMode.GetValue(form)).Checked, "tabs:mode");
      Check(selector.Items.Count == 4 && tiles.Controls.Count == 4, "tabs:counts");
      Check(header.Height == height && content.Bounds == bounds, "tabs:geometry");
      Check(selector.Visible && !list.Visible, "narrow:compact-selector");
      if (selector.SelectedIndex >= 0) Usable(details.Controls[selector.SelectedIndex], "selected detail");
      else Check(false, "tab:selected");
      Restore(form, header, content, height, bounds, "tabsRestore");
      // Owned SIMULATED window: exercise actual viewport scrolling at minimum size.
      form.Size = new Size(600, 420); Pump();
      var page = (Panel)details.Controls[selector.SelectedIndex];
      var heading = (Label)page.Controls["heading"];
      heading.Text = String.Concat(Enumerable.Repeat("SIMULATED long project title ", 12));
      var summary = (TextBox)page.Controls["summary"];
      summary.Text += String.Concat(Enumerable.Repeat("\r\nSIMULATED long source evidence", 8));
      var toggle = page.Controls.OfType<Button>().Single();
      toggle.PerformClick(); Pump();
      var detail = (TextBox)page.Controls["details"];
      foreach (Size size in new Size[] { new Size(600, 420), new Size(1000, 800), new Size(600, 420) }) {
        form.Size = size; Pump();
        Check(selector.Visible == (size.Width < 780) && list.Visible != selector.Visible,
          "wide:native-list/narrow:native-selector");
        Check(list.SelectedIndex == selector.SelectedIndex && details.Controls[selector.SelectedIndex] == page,
          "active session remains selected after resize");
        Check(page.AutoScroll && detail.Visible, "expanded:scroll-container");
        page.ScrollControlIntoView(toggle); Pump();
        Check(page.ClientRectangle.IntersectsWith(toggle.Bounds), "expanded:toggle-reachable");
        page.AutoScrollPosition = new Point(0, page.AutoScrollMinSize.Height); Pump();
        Check(detail.Bottom <= page.ClientSize.Height && detail.Bottom > 0,
          "expanded:detail-bottom-and-scrollbars-reachable");
        Check(detail.ScrollBars == ScrollBars.Both && !detail.WordWrap, "expanded:two-axis-detail");
        page.ScrollControlIntoView(heading); Pump();
        Check(page.ClientRectangle.IntersectsWith(heading.Bounds), "expanded:title-reachable");
      }

    } catch (Exception error) {
      Failures.Add("exception:" + error.GetBaseException().Message);
    } finally {
      if (form != null) {
        form.Close(); form.Dispose();
        Check(form.IsDisposed, "owned-simulated-form-disposed");
      }
    }
    Console.WriteLine(new JavaScriptSerializer().Serialize(new { stages = Stages, failures = Failures }));
    return Failures.Count == 0 ? 0 : 1;
  }
}
`, "utf8");
    const compiled = spawnSync(await compilerPath(), [
      "/nologo", "/codepage:65001", "/target:exe", "/main:StartupLayoutProbe",
      "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
      "/reference:System.Web.Extensions.dll", `/out:${executable}`, multiSource, probePath
    ], { encoding: "utf8", timeout: 25000, windowsHide: true });
    assert.equal(compiled.status, 0, `${compiled.error || ""}\n${compiled.stdout}\n${compiled.stderr}`);
    const result = await new Promise((resolve, reject) => {
      const child = spawn(executable, [snapshotsPath], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      const timer = setTimeout(() => { child.kill(); reject(new Error("Startup layout probe timed out after 75s")); }, 75000);
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const outputLines = result.stdout.trim().split(/\r?\n/);
    assert.equal(outputLines.filter(line => line === 'ATC_WINDOW_SHOWN_V1').length, 1);
    const evidence = JSON.parse(outputLines.filter(line => line !== 'ATC_WINDOW_SHOWN_V1').join('\n'));
    assert.deepEqual(evidence.failures, []);
    console.log(JSON.stringify(evidence));
    console.log(`SIMULATED overview geometry: ${evidence.stages.filter(stage => stage.overview).length} card/tab samples; no failures`);
  } finally {
    const currentReal = await realpath(owned);
    assert.equal(currentReal, ownedReal);
    assert.equal(path.dirname(currentReal), await realpath(cache));
    assert.ok(path.basename(currentReal).startsWith("startup-layout-"));
    await rm(currentReal, { recursive: true, force: true });
    console.log("SIMULATED layout probe exited; owned fixture directory removed");
  }
});

test('multi-chat native close signal distinguishes system close, cancellation and internal shutdown', {
  skip: process.platform !== 'win32' ? 'requires Windows WinForms' : false
}, async () => {
  const compiler = await compilerPath();
  const directory = await mkdtemp(path.join(project, '.cache', 'owned-multi-close-'));
  try {
    const probe = path.join(directory, 'Probe.cs');
    const exe = path.join(directory, 'Probe.exe');
    await writeFile(probe, `
using System;
using System.IO;
using System.Reflection;
using System.Windows.Forms;
internal static class Probe {
  static void Check(bool value, string label) { if (!value) throw new Exception(label); }
  static void SystemClose(Form form) {
    object[] args = { Message.Create(form.Handle, 0x112, new IntPtr(0xF060), IntPtr.Zero) };
    typeof(MultiChatWindow).GetMethod("WndProc", BindingFlags.NonPublic | BindingFlags.Instance).Invoke(form, args);
  }
  static Form New() { Form form = (Form)Activator.CreateInstance(typeof(MultiChatWindow), true); IntPtr handle = form.Handle; return form; }
  [STAThread] static int Main() { try { Run(); return 0; } catch(Exception e) { Console.Error.WriteLine(e.Message); return 1; } }
  static void Run() {
    TextWriter output = Console.Out; StringWriter signals = new StringWriter(); Console.SetOut(signals);
    using (Form form = New()) { form.Close(); }
    Check(signals.ToString() == "", "programmatic Close is not user intent");
    using (Form form = New()) {
      FormClosingEventHandler cancel = delegate(object sender, FormClosingEventArgs e) { e.Cancel = true; };
      form.FormClosing += cancel; SystemClose(form);
      Check(!form.IsDisposed, "system close canceled");
      form.FormClosing -= cancel; form.Close();
    }
    Check(signals.ToString() == "", "canceled system close must clear intent");
    using (Form form = New()) {
      object returned = typeof(MultiChatWindow).GetMethod("ReadInput", BindingFlags.NonPublic | BindingFlags.Instance).Invoke(form, null);
      Check(returned == null, "actual void ReadInput returned after stdin EOF");
      Check(!form.IsDisposed, "owned form alive before queued EOF Close runs");
      Application.DoEvents(); Check(form.IsDisposed, "EOF closes the owned form");
    }
    Check(signals.ToString() == "", "internal shutdown emits no user signal");
    using (Form form = New()) { SystemClose(form); Check(form.IsDisposed, "system close disposes"); }
    Check(signals.ToString().Trim() == "ATC_WINDOW_USER_CLOSED_V1", "one fixed user-close marker only");
    signals.GetStringBuilder().Length = 0;
    using (Form form = New()) {
      form.FormClosing += delegate { typeof(MultiChatWindow).GetMethod("ReadInput", BindingFlags.NonPublic | BindingFlags.Instance).Invoke(form, null); };
      SystemClose(form);
    }
    Check(signals.ToString().Trim() == "ATC_WINDOW_USER_CLOSED_V1", "real UI intent survives a concurrent EOF");
    Console.SetOut(output); Console.WriteLine("owned close paths passed");
  }
}`);
    const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/codepage:65001', '/main:Probe',
      '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
      `/out:${exe}`, multiSource, probe], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stdout + compiled.stderr);
    const run = spawnSync(exe, [], { windowsHide: true, encoding: 'utf8', timeout: 10000, env: { ...process.env } });
    assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
    assert.equal(run.stdout.trim(), 'owned close paths passed');
  } finally {
    const relative = path.relative(path.join(project, '.cache'), await realpath(directory));
    assert.match(relative, /^owned-multi-close-[^\\/]+$/);
    await rm(directory, { recursive: true, force: true });
  }
});
