import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const scenarios = [
  "bridge-inputs", "terminal-groups", "source-identities", "host-scope-identities", "anonymous-rows",
  "terminal-summaries", "restore-latest-and-input", "close-path",
  "layout-normal", "layout-controlled-150-percent", "hook-terminal-groups", "hook-capacity-and-clear",
  "layout-native-refresh", "approved-desktop", "desktop-actions", "copy-and-row-identity"
];

const probeSource = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Probe {
    static readonly BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly string[] Terminal = {
        "succeeded", "failed", "cancelled", "not_run", "returned", "denied"
    };
    static bool English;
    static List<string> Errors;
    static string L(string en, string zh) { return English ? en : zh; }
    static void Check(bool ok, string message) { if (!ok) Errors.Add(message); }
    static T Field<T>(Form form, string name) where T : class {
        FieldInfo field = form.GetType().GetField(name, Private);
        T value = field == null ? null : field.GetValue(form) as T;
        if (value == null)
            throw new InvalidOperationException("Assertion: required " + typeof(T).Name + " " + name + " is missing");
        return value;
    }
    static Dictionary<string, object> Row(string marker, string state,
        string source, string call, string selection) {
        Dictionary<string, object> row = new Dictionary<string, object> {
            { "capabilityId", source == "codex-observer" ? "SIMULATED_HOST_TOOL" : "SIMULATED_" + marker },
            { "toolName", "SIMULATED_" + marker },
            { "taskLabel", "SIMULATED_" + marker },
            { "selectedCapabilityName", "SIMULATED_SELECTED_" + marker },
            { "actualCapabilityName", "SIMULATED_ACTUAL_" + marker },
            { "state", state }, { "source", source },
            { "callId", call }, { "selectionId", selection },
            { "reason", "none" }, { "quality", "not_assessed" },
            { "scope", "thread_tail" }, { "ordering", "unknown" }
        };
        if (source == "codex-observer") {
            row["threadId"] = "SIMULATED_THREAD";
            row["turnId"] = "SIMULATED_TURN";
        }
        return row;
    }
    static Dictionary<string, object> Agent(string marker, string state, string id) {
        return Row(marker, state, "agent_reported", null, id);
    }
    static Dictionary<string, object> Host(string marker, string state, string id) {
        return Row(marker, state, "codex-observer", id, null);
    }
    static Dictionary<string, object> Current(string marker, string state, string id) {
        Dictionary<string, object> row = Agent(marker, state, id);
        row.Remove("source");
        return row;
    }
    static Dictionary<string, object> ScopedHost(string marker, string state, string call,
        string thread, string turn, string capability) {
        Dictionary<string, object> row = Host(marker, state, call);
        row["threadId"] = thread;
        row["turnId"] = turn;
        row["capabilityId"] = capability;
        return row;
    }
    static Dictionary<string, object> Snapshot(params Dictionary<string, object>[] rows) {
        return new Dictionary<string, object> {
            { "displayMode", "advisor" },
            { "current", Current("CURRENT_ACTIVE", "waiting", "SIMULATED_CURRENT") },
            { "hostCurrent", Host("HOST_ACTIVE", "running", "SIMULATED_HOST") },
            { "observer", new Dictionary<string, object> {
                { "state", "observing" }, { "threadId", "SIMULATED_SCOPE_ONLY" },
                { "lastReadAt", "SIMULATED_LAST_READ" },
                { "lastErrorCode", "SIMULATED_NO_ERROR" }, { "cleanupFailed", false },
                { "coverage", new Dictionary<string, object> {
                    { "turnCount", 7 }, { "raw", new Dictionary<string, object> {
                        { "available", true }, { "truncated", false }, { "unscopedItems", 2 }
                    } }
                } }
            } },
            { "history", rows }
        };
    }
    static void Apply(Form form, Dictionary<string, object> snapshot) {
        string before = Json.Serialize(snapshot);
        form.GetType().GetField("latest", Private).SetValue(form, snapshot);
        form.GetType().GetMethod("ApplyLatest", Private).Invoke(form, null);
        Check(Json.Serialize(snapshot) == before, "applying must not mutate supplied snapshot");
    }
    static void Toggle(Form form, bool value) { Field<CheckBox>(form, "hideEnded").Checked = value; }
    static string History(Form form) { return Field<TextBox>(form, "history").Text; }
    static string Summary(Form form) {
        return Field<Label>(form, "task").Text + "\n" +
            Field<Label>(form, "capabilities").Text + "\n" +
            Field<Label>(form, "status").Text + "\n" + Field<Label>(form, "elapsed").Text;
    }
    static void Present(string text, string marker, bool expected) {
        Check(text.Contains("SIMULATED_" + marker) == expected,
            (expected ? "retain " : "hide ") + "SIMULATED_" + marker);
    }
    static void Click(Button button) {
        typeof(Button).GetMethod("OnClick", Private).Invoke(button, new object[] { EventArgs.Empty });
    }
    static void Groups(Form form) {
        Check(!Field<CheckBox>(form, "hideEnded").Checked, "hideEnded defaults unchecked");
        List<Dictionary<string, object>> rows = new List<Dictionary<string, object>>();
        foreach (string state in Terminal) {
            string id = "SIMULATED_GROUP_" + state;
            rows.Add(Agent("EARLY_" + state, "selected", id));
            rows.Add(Agent("RUN_" + state, "running", id));
            rows.Add(Agent("END_" + state, state, id));
        }
        foreach (string state in new string[] { "running", "waiting", "selected", "unknown" })
            rows.Add(Agent("KEEP_" + state, state, "SIMULATED_ACTIVE_" + state));
        Apply(form, Snapshot(rows.ToArray()));
        string full = History(form);
        foreach (Dictionary<string, object> row in rows)
            Check(full.Contains((string)row["capabilityId"]), "default retains " + row["capabilityId"]);
        Toggle(form, true);
        foreach (string state in Terminal)
            foreach (string prefix in new string[] { "EARLY_", "RUN_", "END_" })
                Present(History(form), prefix + state, false);
        foreach (string state in new string[] { "running", "waiting", "selected", "unknown" })
            Present(History(form), "KEEP_" + state, true);
    }
    static void Identities(Form form) {
        Apply(form, Snapshot(
            Host("HOST_EARLY", "running", "SIMULATED_SHARED"),
            Host("HOST_END", "returned", "SIMULATED_SHARED"),
            Agent("AGENT_SAME_RAW", "running", "SIMULATED_SHARED"),
            Agent("AGENT_EARLY", "selected", "SIMULATED_AGENT_DONE"),
            Agent("AGENT_END", "failed", "SIMULATED_AGENT_DONE"),
            Host("HOST_SAME_RAW", "waiting", "SIMULATED_AGENT_DONE"),
            Row("HOST_OTHER_CALL", "running", "codex-observer", "SIMULATED_OTHER_CALL", "SIMULATED_SHARED_SELECTION"),
            Row("HOST_SHARED_SELECTION_END", "denied", "codex-observer", "SIMULATED_DONE_CALL", "SIMULATED_SHARED_SELECTION"),
            Row("AGENT_OTHER_SELECTION", "waiting", "agent_reported", "SIMULATED_SHARED_CALL", "SIMULATED_OTHER_SELECTION"),
            Row("AGENT_SHARED_CALL_END", "cancelled", "agent_reported", "SIMULATED_SHARED_CALL", "SIMULATED_DONE_SELECTION"),
            Row("HOST_DIFFERENT_SELECTION", "selected", "codex-observer", "SIMULATED_SHARED", "SIMULATED_DISTINCT"),
            Row("AGENT_DIFFERENT_CALL", "running", "agent_reported", "SIMULATED_DISTINCT", "SIMULATED_AGENT_DONE")
        ));
        Toggle(form, true);
        foreach (string marker in new string[] {
            "HOST_EARLY", "HOST_END", "AGENT_EARLY", "AGENT_END",
            "HOST_SHARED_SELECTION_END", "AGENT_SHARED_CALL_END",
            "HOST_DIFFERENT_SELECTION", "AGENT_DIFFERENT_CALL"
        }) Present(History(form), marker, false);
        foreach (string marker in new string[] {
            "AGENT_SAME_RAW", "HOST_SAME_RAW", "HOST_OTHER_CALL", "AGENT_OTHER_SELECTION"
        }) Present(History(form), marker, true);
    }
    static void HostScopes(Form form) {
        List<Dictionary<string, object>> rows = new List<Dictionary<string, object>>();
        rows.Add(Host("SCOPE_EARLY", "running", "SIMULATED_SCOPE_CALL"));
        rows.Add(Host("SCOPE_END", "returned", "SIMULATED_SCOPE_CALL"));
        rows.Add(ScopedHost("OTHER_THREAD", "running", "SIMULATED_SCOPE_CALL",
            "SIMULATED_OTHER_THREAD", "SIMULATED_TURN", "SIMULATED_HOST_TOOL"));
        rows.Add(ScopedHost("OTHER_TURN", "running", "SIMULATED_SCOPE_CALL",
            "SIMULATED_THREAD", "SIMULATED_OTHER_TURN", "SIMULATED_HOST_TOOL"));
        rows.Add(ScopedHost("OTHER_CAPABILITY", "running", "SIMULATED_SCOPE_CALL",
            "SIMULATED_THREAD", "SIMULATED_TURN", "SIMULATED_OTHER_TOOL"));
        rows.Add(ScopedHost("NULL_TURN_EARLY", "running", "SIMULATED_NULL_TURN_CALL",
            "SIMULATED_THREAD", null, "SIMULATED_HOST_TOOL"));
        rows.Add(ScopedHost("NULL_TURN_END", "returned", "SIMULATED_NULL_TURN_CALL",
            "SIMULATED_THREAD", null, "SIMULATED_HOST_TOOL"));
        rows.Add(Host("NONNULL_TURN", "running", "SIMULATED_NULL_TURN_CALL"));
        foreach (string field in new string[] { "threadId", "capabilityId", "callId" })
            foreach (string shape in new string[] { "missing", "empty" }) {
                string marker = "INCOMPLETE_" + field + "_" + shape;
                Dictionary<string, object> running = Host(marker + "_RUN", "running", "SIMULATED_" + marker);
                Dictionary<string, object> ended = Host(marker + "_END", "returned", "SIMULATED_" + marker);
                if (shape == "missing") {
                    running.Remove(field);
                    ended.Remove(field);
                } else {
                    running[field] = "";
                    ended[field] = "";
                }
                rows.Add(running);
                rows.Add(ended);
            }
        Apply(form, Snapshot(rows.ToArray()));
        foreach (Dictionary<string, object> row in rows)
            Check(History(form).Contains((string)row["toolName"]),
                "default retains " + row["toolName"]);
        Toggle(form, true);
        foreach (string marker in new string[] {
            "SCOPE_EARLY", "SCOPE_END", "NULL_TURN_EARLY", "NULL_TURN_END"
        }) Present(History(form), marker, false);
        foreach (string marker in new string[] {
            "OTHER_THREAD", "OTHER_TURN", "OTHER_CAPABILITY", "NONNULL_TURN"
        }) Present(History(form), marker, true);
        foreach (string field in new string[] { "threadId", "capabilityId", "callId" })
            foreach (string shape in new string[] { "missing", "empty" }) {
                Present(History(form), "INCOMPLETE_" + field + "_" + shape + "_RUN", true);
                Present(History(form), "INCOMPLETE_" + field + "_" + shape + "_END", false);
            }
    }
    static void Anonymous(Form form) {
        List<Dictionary<string, object>> rows = new List<Dictionary<string, object>>();
        foreach (string source in new string[] { "codex-observer", "agent_reported" }) {
            foreach (string state in Terminal)
                rows.Add(Row("ANON_" + source + "_" + state, state, source, null, null));
            foreach (string state in new string[] { "running", "waiting", "unknown" })
                rows.Add(Row("ANON_" + source + "_" + state, state, source, null, null));
        }
        Apply(form, Snapshot(rows.ToArray()));
        Toggle(form, true);
        foreach (Dictionary<string, object> row in rows)
            Check(History(form).Contains((string)row["toolName"]) ==
                !Array.Exists(Terminal, delegate(string s) { return s == (string)row["state"]; }),
                "anonymous row handled only by explicit state: " + row["toolName"]);
    }
    static void Summaries(Form form) {
        Toggle(form, true);
        foreach (string mode in new string[] { "advisor", "desktop" })
            foreach (string state in Terminal) {
                Dictionary<string, object> snapshot = Snapshot(Agent("UNRELATED_HISTORY", "running", "SIMULATED_UNRELATED"));
                snapshot["displayMode"] = mode;
                snapshot["current"] = Current("TERMINAL_CURRENT", state, "SIMULATED_TERMINAL_CURRENT");
                snapshot["hostCurrent"] = Host("TERMINAL_HOST", state, "SIMULATED_TERMINAL_HOST");
                Apply(form, snapshot);
                string summary = Summary(form);
                Present(summary, "TERMINAL_CURRENT", false);
                Present(summary, "TERMINAL_HOST", false);
                Check(Regex.IsMatch(summary, L(@"(?is)(hid(?:e|den).*?(end|complet)|(end|complet).*?hid(?:e|den))",
                    @"(隐藏.*(结束|完成)|(结束|完成).*隐藏)")), mode + "/" + state + " honest hidden-item message");
                Check(!Regex.IsMatch(summary, L(@"(?is)no\s+(running|active)\s+(work|tasks?|calls?)",
                    @"没有.*(运行|任务)|无运行")), "hidden summary must not claim chat-wide inactivity");
                Present(History(form), "UNRELATED_HISTORY", true);
                Present(History(form), "SCOPE_ONLY", true);
                Present(History(form), "LAST_READ", true);
                Check(Field<Label>(form, "observer").Text.Contains(L("Observing", "观察中")),
                    "observation status retained");
                Check(History(form).Contains(L("Covered turns: 7", "覆盖轮数：7")),
                    "observation coverage retained");
            }
    }
    static void HookGroups(Form form) {
        Dictionary<string, object> pre = Host("HOOK_PRE", "running", "SIMULATED_HOOK_CALL");
        Dictionary<string, object> post = Host("HOOK_POST", "returned", "SIMULATED_HOOK_CALL");
        foreach (Dictionary<string, object> row in new Dictionary<string, object>[] { pre, post }) {
            row["source"] = "host-hook"; row["capabilityId"] = "host.hook"; row["scope"] = "hook_thread";
        }
        Dictionary<string, object> snapshot = Snapshot(pre, post, Agent("KEEP_AGENT", "waiting", "SIMULATED_AGENT"));
        snapshot["displayMode"] = "desktop"; snapshot["hostCurrent"] = null; snapshot["hookCurrent"] = post;
        Apply(form, snapshot);
        Present(History(form), "HOOK_PRE", true); Present(History(form), "HOOK_POST", true);
        Toggle(form, true);
        Present(History(form), "HOOK_PRE", false); Present(History(form), "HOOK_POST", false);
        Present(History(form), "KEEP_AGENT", true);
        Check(Field<Label>(form, "task").Text.Contains(L("hidden", "已隐藏")), "Hook terminal summary hides");
        Toggle(form, false); Present(History(form), "HOOK_PRE", true); Present(History(form), "HOOK_POST", true);
    }
    static void HookCapacity(Form form) {
        Dictionary<string, object> pre = Host("HOOK_CAPACITY", "running", "SIMULATED_HOOK_CAPACITY");
        pre["source"] = "host-hook";
        Dictionary<string, object> snapshot = Snapshot(pre);
        snapshot["displayMode"] = "desktop"; snapshot["hostCurrent"] = null;
        snapshot["hookCurrent"] = pre;
        snapshot["hook"] = new Dictionary<string, object> {
            { "state", "recent_event" }, { "capacityLimited", true }, { "lastEventAt", "SIMULATED_TIME" }
        };
        Apply(form, snapshot);
        string detail = Field<Label>(form, "hookStatus").Text;
        Check(detail.Contains(L("capacity", "容量")) && detail.Contains(L("next turn", "下一轮")),
            "capacity limitation and recovery must be rendered in actual window controls");
        snapshot["hookCurrent"] = null;
        Apply(form, snapshot);
        Present(Summary(form), "HOOK_CAPACITY", false);
        Present(History(form), "HOOK_CAPACITY", true);
        ((Dictionary<string, object>)snapshot["hook"])["capacityLimited"] = false;
        Apply(form, snapshot);
        Check(!Field<Label>(form, "hookStatus").Text.Contains(L("capacity", "容量")), "recovered capacity clears warning");
    }
    static void Restore(Form form) {
        Dictionary<string, object> first = Snapshot(
            Agent("FIRST_DONE", "succeeded", "SIMULATED_FIRST_DONE"),
            Agent("FIRST_ACTIVE", "running", "SIMULATED_FIRST_ACTIVE"));
        first["current"] = Current("FIRST_SUMMARY", "failed", "SIMULATED_FIRST_SUMMARY");
        string supplied = Json.Serialize(first);
        Apply(form, first);
        string full = History(form), summary = Summary(form);
        Toggle(form, true);
        Present(History(form), "FIRST_DONE", false);
        Toggle(form, false);
        Check(History(form) == full && Summary(form) == summary, "unchecking restores original history and summary");
        Check(Json.Serialize(first) == supplied, "toggling preserves first supplied snapshot");
        Toggle(form, true);
        Dictionary<string, object> second = Snapshot(
            Agent("LATEST_DONE", "returned", "SIMULATED_LATEST_DONE"),
            Agent("LATEST_ACTIVE", "waiting", "SIMULATED_LATEST_ACTIVE"));
        second["current"] = Current("LATEST_SUMMARY", "cancelled", "SIMULATED_LATEST_SUMMARY");
        supplied = Json.Serialize(second);
        TextBox history = Field<TextBox>(form, "history");
        history.Select(3, 5);
        Apply(form, second);
        Check(history.SelectionStart == 3 && history.SelectionLength == 5, "history update retains text selection");
        Present(History(form), "LATEST_ACTIVE", true);
        Present(History(form), "LATEST_DONE", false);
        Present(History(form), "FIRST_ACTIVE", false);
        Toggle(form, false);
        Present(History(form), "LATEST_DONE", true);
        Present(Summary(form), "LATEST_SUMMARY", true);
        Present(History(form), "FIRST_DONE", false);
        string restored = History(form), restoredSummary = Summary(form);
        Apply(form, second);
        Check(History(form) == restored && Summary(form) == restoredSummary,
            "restored latest snapshot equals unfiltered rendering");
        Check(Json.Serialize(second) == supplied, "new snapshot and toggles leave supplied input unchanged");
    }
    static void ClosePath(Form form) {
        Button close = Field<Button>(form, "closeWindow");
        IntPtr handle = form.Handle;
        bool closed = false;
        form.FormClosed += delegate { closed = true; };
        Click(close);
        Check(closed && form.IsDisposed, "closeWindow invokes actual Form.Close and disposes the form");
    }
    static void Layout(Form form, bool scaled) {
        CheckBox hide = Field<CheckBox>(form, "hideEnded");
        Button close = Field<Button>(form, "closeWindow");
        Button expand = Field<Button>(form, "expand");
        Check(hide.Text == L("Hide ended", "隐藏已结束"), "localized hideEnded label");
        Check(close.Text == L("Close window", "关闭浮窗"), "localized closeWindow label");
        SetDpi(form, scaled ? 144 : 96);
        List<Control> bottom = new List<Control> { Field<CheckBox>(form, "top"), hide, expand, close };
        Check(bottom.Count >= 4, "top, hide, close and expand controls retained");
        for (int phase = 0; phase < 3; phase++) {
            form.PerformLayout();
            foreach (Control control in bottom) {
                Check(control.Enabled, "bottom control enabled: " + control.Text);
                Check(form.ClientRectangle.Contains(control.Bounds), "bottom control contained: " + control.Text);
                int chrome = (control is CheckBox ? 24 : 12) * (scaled ? 3 : 2) / 2;
                Size needed = TextRenderer.MeasureText(control.Text, control.Font,
                    new Size(Math.Max(1, control.ClientSize.Width - control.Padding.Horizontal - chrome), Int32.MaxValue),
                    TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
                Check(needed.Height <= control.ClientSize.Height - control.Padding.Vertical,
                    "bottom caption fits: " + control.Text);
            }
            for (int i = 0; i < bottom.Count; i++)
                for (int j = i + 1; j < bottom.Count; j++)
                    Check(!bottom[i].Bounds.IntersectsWith(bottom[j].Bounds),
                        "bottom controls do not overlap: " + bottom[i].Text + "/" + bottom[j].Text);
            if (phase == 2) break;
            Rectangle area = Screen.FromControl(form).WorkingArea;
            form.Location = new Point(area.Right - form.Width, area.Bottom - form.Height);
            Click(expand);
            Check(area.Contains(form.Bounds), "expansion/collapse keeps outer frame within working area");
            if (phase == 0)
                Check(Field<TextBox>(form, "history").ClientSize.Height > 0,
                    "expanded history has usable height");
        }
        Apply(form, Snapshot(Agent("LAYOUT_ENDED", "returned", "SIMULATED_LAYOUT")));
        Toggle(form, true);
        Present(History(form), "LAYOUT_ENDED", false);
        Toggle(form, false);
        Present(History(form), "LAYOUT_ENDED", true);
    }
    static Color PaintedFill(Button button) {
        using (var bitmap = new Bitmap(button.Width, button.Height))
        using (var graphics = Graphics.FromImage(bitmap)) {
            button.GetType().GetMethod("OnPaint", Private).Invoke(button,
                new object[] { new PaintEventArgs(graphics, button.ClientRectangle) });
            return bitmap.GetPixel(10, button.Height / 2);
        }
    }
    static void DesktopActions(Form form) {
        Button toggle = Field<Button>(form, "expand"), close = Field<Button>(form, "closeWindow");
        Check(toggle.ForeColor != Color.White && close.ForeColor == Color.White, "standalone primary close");
        var snapshot = Snapshot(); snapshot["displayMode"] = "desktop";
        Apply(form, snapshot);
        Check(toggle.ForeColor == Color.White && close.BackColor == Color.White &&
            close.FlatAppearance.BorderColor != close.BackColor, "desktop primary toggle and outlined close");
        Check(PaintedFill(toggle).ToArgb() == toggle.BackColor.ToArgb(), "normal native paint fills toggle");
        var type = toggle.GetType();
        type.GetMethod("OnMouseEnter", Private).Invoke(toggle, new object[] { EventArgs.Empty });
        Check(PaintedFill(toggle).ToArgb() == toggle.FlatAppearance.MouseOverBackColor.ToArgb(),
            "hover paints distinct fill");
        type.GetMethod("OnMouseDown", Private).Invoke(toggle,
            new object[] { new MouseEventArgs(MouseButtons.Left, 1, 10, 10, 0) });
        Check(PaintedFill(toggle).ToArgb() == toggle.FlatAppearance.MouseDownBackColor.ToArgb(),
            "press paints distinct fill");
        type.GetMethod("OnMouseUp", Private).Invoke(toggle,
            new object[] { new MouseEventArgs(MouseButtons.Left, 1, 10, 10, 0) });
        type.GetMethod("OnMouseLeave", Private).Invoke(toggle, new object[] { EventArgs.Empty });
        Check(PaintedFill(toggle).ToArgb() == toggle.BackColor.ToArgb(), "normal fill restored on exit");
        Check(toggle.TabStop && close.TabStop && form.GetNextControl(toggle, true) == close,
            "toggle and close retain native keyboard focus order");
        var palette = form.GetType().GetMethod("ApplyPalette", Private);
        palette.Invoke(form, new object[] { true });
        foreach (Button button in new[] { toggle, close })
            Check(button.BackColor == SystemColors.Control && button.ForeColor == SystemColors.ControlText &&
                button.FlatAppearance.BorderColor == SystemColors.WindowText, "high contrast uses system button colors");
        palette.Invoke(form, new object[] { false });
        snapshot["displayMode"] = "advisor"; Apply(form, snapshot);
        Check(toggle.ForeColor != Color.White && close.ForeColor == Color.White, "primary close restored in standalone");
    }
    static void ApprovedDesktop(Form form) {
        var pre = Host("APPROVED_TOOL", "running", "SIMULATED_FULL_CALL_ID");
        pre["source"] = "host-hook"; pre["event"] = "PreToolUse";
        pre["at"] = "2026-11-19T01:08:41.000Z";
        var post = new Dictionary<string, object>(pre);
        post["state"] = "returned"; post["event"] = "PostToolUse";
        post["at"] = "2026-11-19T01:08:42.000Z";
        var snapshot = Snapshot(post, pre);
        snapshot["displayMode"] = "desktop"; snapshot["hookCurrent"] = post;
        Apply(form, snapshot);
        Check(form.Text == L("Single chat", "单聊浮窗"), "approved title");
        Label tool = Field<Label>(form, "task");
        Panel card = tool.Parent as Panel;
        Check(card != null && card.BackColor.B > card.BackColor.R && tool.Left > 0, "pale blue inset call card");
        Check(tool.Text == "SIMULATED_APPROVED_TOOL", "exact tool name");
        int width = form.Width;
        Point anchor = tool.Location;
        Click(Field<Button>(form, "expand"));
        Panel timeline = Field<Panel>(form, "timeline");
        Check(form.Width == width && tool.Location == anchor, "toggle preserves width and card");
        Check(timeline.Height > 0 && timeline.Top >= Field<Label>(form, "observer").Bottom &&
            timeline.Bottom <= Field<Button>(form, "expand").Top, "timeline between source and footer");
        string rows = "";
        foreach (Control row in timeline.Controls)
            foreach (Control label in row.Controls) rows += label.Text + "\n";
        Check(rows.IndexOf("PostToolUse", StringComparison.Ordinal) >= 0 &&
            rows.IndexOf("PreToolUse", StringComparison.Ordinal) > rows.IndexOf("PostToolUse", StringComparison.Ordinal),
            "latest-first actual Hook event types");
        Check(rows.Contains("SIMULATED_FULL_CALL_ID") &&
            rows.Contains(L("Call returned", "调用已返回")) && rows.Contains(L("Call started", "开始调用")),
            "localized actions and full call ID are rendered");
        string local = DateTimeOffset.Parse((string)post["at"], CultureInfo.InvariantCulture)
            .ToLocalTime().ToString("HH:mm:ss", CultureInfo.InvariantCulture);
        Check(rows.Contains(local) && Field<Label>(form, "callTime").Text == local,
            "timeline and card show local event time");
        Check(timeline.AutoScroll && timeline.TabStop, "timeline is an independently scrollable native viewport");
        TextBox details = Field<TextBox>(form, "history");
        Check(details.Height == 0, "verbose details are secondary");
        Click(Field<Button>(form, "details"));
        Check(details.ReadOnly && details.Height > 0 && timeline.Height > 0,
            "details are copyable without replacing the timeline");
        Click(Field<Button>(form, "details"));
        Check(History(form).Contains((string)post["at"]), "exact source instant remains copyable");
        Toggle(form, true);
        Check(timeline.Controls.Count == 0 && Field<Label>(form, "timelineEmpty").Height > 0,
            "ended Hook group filtered from timeline and replaced with the empty state");
        var observer = Host("OBSERVER_UNKNOWN_TIME", "returned", "SIMULATED_OBSERVED_CALL");
        observer["at"] = "3"; observer["receivedAt"] = post["at"];
        snapshot["hostCurrent"] = observer; snapshot["hookCurrent"] = null;
        snapshot["history"] = new[] { observer, pre, post };
        Toggle(form, false);
        Apply(form, snapshot);
        Check(Field<Label>(form, "callTime").Text == "", "card never invents a source time from a receipt or malformed date");
        Control last = timeline.Controls[2];
        string observerTime = last.Controls[0].Text;
        string warning = L("IPC unauthenticated", "IPC 未认证");
        Check(Field<Label>(form, "hookStatus").Text.Contains(warning) && History(form).Contains(warning) &&
            !Field<Label>(form, "status").Text.Contains(warning), "mixed sources retain the full Hook warning once in summary and also in details");
        foreach (Control row in timeline.Controls)
            foreach (Control label in row.Controls)
                Check(!label.Text.Contains(warning), "timeline rows use short source labels");
        Control latestRow = timeline.Controls[0];
        Check(latestRow.Controls[4].Bounds.IntersectsWith(new Rectangle(
                latestRow.Controls[4].Left, latestRow.Controls[1].Top,
                latestRow.Controls[4].Width, latestRow.Controls[1].Height)),
            "tool and event state share a line for a regular row");
        Check(observerTime == "" && last.Controls[2].Text == L("Observer", "观察器"),
            "undated observer row is distinguishable from actual Hook events");
        Click(Field<Button>(form, "expand"));
        Check(form.Width == width && timeline.Height == 0, "collapse leaves card width and releases timeline");
        string longTool = "SIMULATED_" + new string('x', 118);
        observer["toolName"] = longTool;
        Apply(form, snapshot);
        Check(tool.Text == longTool && tool.Height > tool.Font.Height * 2,
            "long unbroken exact tool name wraps across multiple lines");
        // Give the owned control tree a short working area at 200% without
        // changing monitor settings. The timeline and outer window scroll independently.
        typeof(Control).GetMethod("CreateControl", Private, null, new Type[] { typeof(bool) }, null)
            .Invoke(form, new object[] { true });
        SetDpi(form, 192);
        Rectangle area = Screen.FromControl(form).WorkingArea;
        Rectangle shortArea = new Rectangle(area.Left, area.Top, area.Width, Math.Min(area.Height, 610));
        MethodInfo layout = form.GetType().GetMethod("LayoutSummaryIn", Private);
        width = form.Width;
        var many = new List<Dictionary<string, object>>();
        for (int i = 0; i < 12; i++) {
            var row = new Dictionary<string, object>(pre);
            row["callId"] = "SIMULATED_SHORT_" + i;
            many.Add(row);
        }
        snapshot["history"] = many.ToArray();
        snapshot["hookCurrent"] = pre;
        Click(Field<Button>(form, "expand"));
        for (int refresh = 0; refresh < 4; refresh++) {
            snapshot["history"] = many.GetRange(refresh, many.Count - refresh).ToArray();
            Apply(form, snapshot);
            layout.Invoke(form, new object[] { shortArea });
            form.PerformLayout();
            Check(shortArea.Contains(form.Bounds) && form.Width == width && !form.HorizontalScroll.Visible,
                "short 200 percent desktop refresh remains bounded and stable");
            Check(timeline.VerticalScroll.Visible && !timeline.HorizontalScroll.Visible,
                "long desktop timeline has vertical scrolling without horizontal overflow");
            timeline.AutoScrollPosition = new Point(0, timeline.VerticalScroll.Maximum);
            Check(timeline.AutoScrollPosition.Y < 0, "timeline can reach older calls");
            form.AutoScrollPosition = new Point(0, form.VerticalScroll.Maximum);
            Check(form.ClientRectangle.Contains(Field<Button>(form, "closeWindow").Bounds),
                "outer short viewport can reach the close action");
        }
    }
    static void CopyAndRows(Form form) {
        var first = Host("EXACT_TOOL", "returned", "SIMULATED_exact:ID/1");
        var second = Host("EXACT_TOOL", "running", "SIMULATED_exact:ID/2");
        var snapshot = Snapshot(first, second);
        snapshot["displayMode"] = "desktop";
        snapshot["hostCurrent"] = second;
        string copied = null; int writes = 0;
        form.GetType().GetField("clipboardWriter", Private).SetValue(form,
            new Action<string>(delegate(string value) { copied = value; writes++; }));
        Button copy = Field<Button>(form, "copyId");
        Click(copy);
        Check(writes == 0, "standalone has no copy source");
        Apply(form, snapshot);
        Check(copy.Text == L("Copy ID", "复制 ID") && copy.TabStop && copy.Enabled,
            "localized keyboard accessible copy control");
        Rectangle buttonBounds = copy.Bounds;
        form.GetType().GetField("clipboardWriter", Private).SetValue(form,
            new Action<string>(delegate(string value) { throw new ExternalException("SIMULATED_BUSY"); }));
        Click(copy);
        Check(copy.Text == L("Busy · Retry", "剪贴板忙 · 重试"), "busy never claims success");
        form.GetType().GetField("clipboardWriter", Private).SetValue(form,
            new Action<string>(delegate(string value) { copied = value; writes++; }));
        Click(copy);
        Check(copied == (string)second["callId"] && writes == 1 &&
            copy.Text == L("Copied", "已复制"), "explicit exact displayed ID copied");
        Check(copy.Bounds == buttonBounds,
            "feedback does not move or resize controls");
        form.GetType().GetField("copyFeedbackUntil", Private).SetValue(form, DateTime.UtcNow.AddSeconds(-1));
        typeof(Timer).GetMethod("OnTick", Private).Invoke(Field<Timer>(form, "timer"), new object[] { EventArgs.Empty });
        Check(copy.Text == L("Copy ID", "复制 ID"), "copy feedback expires inline");
        Click(copy);
        second["callId"] = "SIMULATED_changed"; Apply(form, snapshot);
        Check(copy.Text == L("Copy ID", "复制 ID"), "ID change clears feedback");
        Click(copy); Check(copied == "SIMULATED_changed", "changed ID is the copy source");
        Click(Field<Button>(form, "expand"));
        Panel timeline = Field<Panel>(form, "timeline");
        Check(timeline.Controls.Count == 2, "actual rendered timeline rows");
        foreach (Control row in timeline.Controls) {
            bool exact = false, id = false, source = false;
            foreach (Control label in row.Controls) {
                if (label.Text == "SIMULATED_EXACT_TOOL") exact = label.Font.Bold;
                id |= label.Text.StartsWith("SIMULATED_exact:") || label.Text == "SIMULATED_changed";
                source |= label.Text.Contains(L("Observer", "观察器"));
            }
            Check(exact && id && source, "each same-tool row emphasizes exact tool and retains ID and source");
        }
        second["state"] = "returned"; Apply(form, snapshot); Toggle(form, true);
        Check(!copy.Enabled && copy.Text == L("Copy ID", "复制 ID"), "hidden ID disables copying and clears feedback");
        Click(copy); Check(writes == 3, "hidden ID cannot invoke writer");
        Toggle(form, false); second["callId"] = ""; Apply(form, snapshot);
        Click(copy); Check(!copy.Enabled && writes == 3, "empty ID cannot invoke writer");
        second["at"] = "2026-11-19T01:08:42.000Z";
        Click(Field<Button>(form, "expand"));
        string regularId = "SIMULATED-0116-5d82-41ca-bf8b-83e02aa80f4e";
        string longId = "SIMULATED_" + new string('x', 140);
        var palette = form.GetType().GetMethod("ApplyPalette", Private);
        Panel card = Field<Panel>(form, "callCard");
        MethodInfo layout = form.GetType().GetMethod("LayoutSummaryIn", Private);
        foreach (int dpi in new int[] { 96, 144, 192 }) {
            SetDpi(form, dpi);
            foreach (int viewportWidth in new int[] { 1600, 800 })
            foreach (string value in new string[] { regularId, longId }) {
                second["callId"] = value;
                Apply(form, snapshot);
                layout.Invoke(form, new object[] { new Rectangle(0, 0, viewportWidth, 1080) });
                Label idLabel = Field<Label>(form, "capabilities"), time = Field<Label>(form, "callTime");
                Size idText = TextRenderer.MeasureText(value, idLabel.Font, new Size(idLabel.Width, Int32.MaxValue),
                    TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
                Check(form.Width <= viewportWidth && idLabel.Text == value && idText.Height <= idLabel.Height &&
                    card.ClientRectangle.Contains(idLabel.Bounds) && copy.Enabled && time.Text.Length == 8 &&
                    card.ClientRectangle.Contains(copy.Bounds) && card.ClientRectangle.Contains(time.Bounds) &&
                    !idLabel.Bounds.IntersectsWith(copy.Bounds) && !idLabel.Bounds.IntersectsWith(time.Bounds) &&
                    !copy.Bounds.IntersectsWith(time.Bounds), "full ID, copy and time fit at " + dpi + " DPI, width " + viewportWidth);
                if (value == regularId && viewportWidth == 1600) {
                    Check(copy.Left > idLabel.Right && copy.Top <= idLabel.Top && copy.Bottom >= idLabel.Bottom,
                        "regular ID shares its row with copy at " + dpi);
                    Check(form.ClientSize.Height * 96 / dpi < 330, "typical compact height below 330 logical pixels");
                    if (dpi == 192)
                        Check(form.Height < 700, "200% compact fixture outer height is below 700 physical pixels");
                } else if (value == longId) {
                    Check(idLabel.Height > idLabel.Font.Height * 2, "long ID wraps at " + dpi);
                }
                foreach (string caption in new string[] { copy.Text, L("Busy · Retry", "剪贴板忙 · 重试") }) {
                    Size needed = TextRenderer.MeasureText(caption, copy.Font);
                    Check(needed.Width <= copy.Width - copy.Padding.Horizontal && needed.Height <= copy.Height,
                        "both copy captions fit at " + dpi);
                }
            }
        }
        Check(form.GetNextControl(Field<Label>(form, "callTime"), true) == copy &&
            copy.TabStop && copy.AccessibleName.Length > 0 && copy.AccessibleDescription.Length > 0,
            "copy participates in native keyboard navigation with an informative accessible name");
        palette.Invoke(form, new object[] { true });
        Check(copy.ForeColor == SystemColors.ControlText && copy.BackColor == SystemColors.Control &&
            Field<Label>(form, "capabilities").ForeColor == SystemColors.WindowText,
            "copy and ID use system colors in high contrast");
        palette.Invoke(form, new object[] { false });
        snapshot["displayMode"] = "advisor"; Apply(form, snapshot);
        Click(copy); Check(!copy.Enabled && writes == 3, "standalone cannot copy descriptive summary");
    }
    static void BridgeInputs(Form form) {
        Dictionary<string, object> snapshot = Snapshot();
        Func<string, object> parse = delegate(string text) { return AgentStatusWindow.ParseSnapshot(text); };
        Check(parse(Json.Serialize(snapshot)) != null, "SIMULATED old input accepted");
        Dictionary<string, object> bridge = new Dictionary<string, object> {
            { "state", "responsive" }, { "lastConfirmedAt", "2026-11-14T00:00:00Z" },
            { "referenceState", "unverified" }, { "lastReferenceAt", null }
        };
        snapshot["bridge"] = bridge;
        Check(parse(Json.Serialize(snapshot)) != null, "SIMULATED valid bridge accepted");
        foreach (string key in new string[] { "state", "referenceState", "lastConfirmedAt", "lastReferenceAt" }) {
            object original = bridge[key];
            foreach (object invalid in new object[] { 1, true, new object[] {}, "malicious\nvalue" }) {
                bridge[key] = invalid;
                Check(parse(Json.Serialize(snapshot)) == null, "SIMULATED rejects invalid " + key);
            }
            bridge.Remove(key); Check(parse(Json.Serialize(snapshot)) == null, "SIMULATED rejects missing " + key);
            bridge[key] = original;
        }
        bridge["extra"] = "SIMULATED";
        Check(parse(Json.Serialize(snapshot)) == null, "SIMULATED rejects extra key"); bridge.Remove("extra");
        bridge["lastConfirmedAt"] = "2026-02-30T00:00:00Z";
        Check(parse(Json.Serialize(snapshot)) == null, "SIMULATED rejects impossible date");
        snapshot["bridge"] = null; Check(parse(Json.Serialize(snapshot)) == null, "SIMULATED rejects null bridge");
        snapshot.Remove("bridge");
        string json = Json.Serialize(snapshot);
        Check(parse(json + new string(' ', 102400 - Encoding.UTF8.GetByteCount(json) - 1)) != null, "SIMULATED exact byte frame accepted");
        Check(parse(json + new string(' ', 102400)) == null, "SIMULATED oversized frame rejected");
    }
    static void SetDpi(Form form, int dpi) {
        form.GetType().GetMethod("ApplyDpi", Private).Invoke(form, new object[] { dpi });
        Check(form.AutoScaleMode == AutoScaleMode.None, "only explicit scaling is active");
        Check(Math.Abs(form.Font.Size - 13F * dpi / 96) < 0.01F && form.Font.Unit == GraphicsUnit.Pixel,
            "body font scaled from a 96 DPI baseline");
        Check(Field<Button>(form, "expand").Height == 34 * dpi / 96, "explicit footer geometry");
    }
    static void NativeRefreshLayout(Form form) {
        // Create the real control tree without showing the form or starting its stdin reader.
        typeof(Control).GetMethod("CreateControl", Private, null, new Type[] { typeof(bool) }, null)
            .Invoke(form, new object[] { true });
        SetDpi(form, 144);
        form.PerformLayout();
        Rectangle area = Screen.FromControl(form).WorkingArea;
        Button expand = Field<Button>(form, "expand");
        TextBox history = Field<TextBox>(form, "history");
        int width = form.Width;
        form.Location = new Point(area.Right - width, area.Bottom - form.Height);
        var shortState = Snapshot();
        var longState = Snapshot();
        var current = (Dictionary<string, object>)longState["current"];
        const string check = "核对当前聊天的助手连接状态与本机工具调用元数据，验证显示结果和权限边界。";
        string detail = check + check + check + check;
        current["taskLabel"] = detail;
        current["selectedCapabilityName"] = detail;
        current["actualCapabilityName"] = detail;
        current["switchFromName"] = detail;
        longState["bridge"] = new Dictionary<string, object> {
            { "state", "multiple" }, { "lastConfirmedAt", "2026-11-19T00:00:00.000Z" },
            { "referenceState", "verified" }, { "lastReferenceAt", "2026-11-19T00:00:00.000Z" }
        };
        longState["hook"] = new Dictionary<string, object> {
            { "state", "recent_event" }, { "capacityLimited", true }, { "lastEventAt", "2026-11-19T00:00:00.000Z" }
        };
        for (int i = 0; i < 12; i++) {
            Apply(form, i % 2 == 0 ? longState : shortState);
            form.PerformLayout();
            Check(area.Contains(form.Bounds), "compact frame escaped working area at refresh " + i);
            Check(form.Width == width && !form.HorizontalScroll.Visible,
                "refresh " + i + " outer width " + form.Width + " vs " + width +
                ", client " + form.ClientSize + ", horizontal " + form.HorizontalScroll.Visible);
            if (form.VerticalScroll.Visible) {
                form.AutoScrollPosition = new Point(0, form.VerticalScroll.Maximum);
            }
            foreach (Control control in form.Controls)
                if ((control is Button || control is CheckBox) && control != Field<Button>(form, "details"))
                    Check(form.ClientRectangle.Contains(control.Bounds), "control out of viewport: " + control.Text);
            if (i == 2 || i == 3) {
                Click(expand);
                form.PerformLayout();
                Check(area.Contains(form.Bounds), "toggle escaped working area");
                if (i == 2) {
                    Check(history.Height > 0, "expanded history has usable height");
                    width = form.Width;
                } else {
                    Check(history.Height == 0, "collapsed history released its height");
                    width = form.Width;
                }
            }
        }
        // Limit only the owned form's working area, independent of the test host's display.
        Rectangle shortArea = new Rectangle(area.Left, area.Top, area.Width, Math.Min(480, area.Height));
        MethodInfo layout = form.GetType().GetMethod("LayoutSummaryIn", Private);
        Apply(form, longState);
        layout.Invoke(form, new object[] { shortArea });
        form.PerformLayout();
        Check(shortArea.Contains(form.Bounds), "compact frame fits the short working area");
        Check(form.Width == width && !form.HorizontalScroll.Visible, "short viewport keeps the outer width");
        Check(form.VerticalScroll.Visible, "short viewport exposes the vertical scrollbar");
        form.AutoScrollPosition = new Point(0, form.VerticalScroll.Maximum);
        Check(form.AutoScrollPosition.Y < 0, "short viewport actually scrolled");
        foreach (Control control in form.Controls)
            if ((control is Button || control is CheckBox) && control != Field<Button>(form, "details"))
                Check(form.ClientRectangle.Contains(control.Bounds), "short display can reach " + control.Text);
        layout.Invoke(form, new object[] { shortArea });
        Check(form.Width == width && form.AutoScrollPosition.Y < 0 &&
            form.ClientRectangle.Contains(expand.Bounds), "layout preserves the scrolled viewport and width");
        Click(expand);
        layout.Invoke(form, new object[] { shortArea });
        form.PerformLayout();
        form.AutoScrollPosition = new Point(0, form.VerticalScroll.Maximum);
        Check(shortArea.Contains(form.Bounds) && !form.HorizontalScroll.Visible &&
            history.Height > 0 && form.ClientRectangle.Contains(history.Bounds),
            "short expanded viewport can reach the history");
        Click(expand);
        layout.Invoke(form, new object[] { shortArea });
        Check(shortArea.Contains(form.Bounds) && history.Height == 0 && !form.HorizontalScroll.Visible,
            "short collapsed viewport fits the work area");
    }
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool AreDpiAwarenessContextsEqual(IntPtr left, IntPtr right);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);

    static void NativeDpi(Form form) {
        IntPtr hwnd = form.Handle;
        uint nativeDpi, monitorX, monitorY;
        try {
            nativeDpi = GetDpiForWindow(hwnd);
            Check(GetDpiForMonitor(MonitorFromWindow(hwnd, 2), 0, out monitorX, out monitorY) == 0 &&
                nativeDpi == monitorX, "hidden owned HWND reports the effective monitor DPI");
            Check(AreDpiAwarenessContextsEqual(GetWindowDpiAwarenessContext(hwnd), new IntPtr(-4)),
                "owned single-chat HWND is per-monitor aware v2");
        } catch (EntryPointNotFoundException) {
            // Legacy Windows uses the supported system/per-monitor fallback.
            return;
        }
        Check(form.Font.Unit == GraphicsUnit.Pixel && form.Font.Size == 13F * nativeDpi / 96 &&
            Field<Button>(form, "expand").Height == (int)((34 * nativeDpi + 48) / 96),
            "native handle scales fonts and geometry exactly once");
        var state = Snapshot(Host("NATIVE_DPI", "returned", "SIMULATED_NATIVE_DPI"));
        state["displayMode"] = "desktop";
        int width = form.Width;
        for (int i = 0; i < 4; i++) {
            Apply(form, state);
            Click(Field<Button>(form, "expand"));
            Check(form.Width == width && Screen.FromControl(form).WorkingArea.Contains(form.Bounds),
                "actual native DPI preserves width and work-area bounds at transition " + i);
        }
    }
    static void Run(string name, Action<Form> action) {
        Errors = new List<string>();
        Form form = null;
        try {
            form = (Form)Activator.CreateInstance(typeof(AgentStatusWindow), true);
            action(form);
        } catch (Exception error) {
            Exception actual = error is TargetInvocationException && error.InnerException != null
                ? error.InnerException : error;
            Errors.Add(actual.Message);
        } finally {
            if (form != null && !form.IsDisposed) {
                Timer timer = Field<Timer>(form, "timer");
                timer.Stop(); timer.Dispose(); form.Dispose();
            }
        }
        Console.WriteLine(Json.Serialize(new { scenario = name, errors = Errors }));
    }
    [STAThread] static void Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        bool nativeDpi = args.Length > 1 && args[1] == "native-dpi";
        if (nativeDpi) AgentStatusWindow.EnableNativeDpi();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        English = args[0] == "en";
        if (nativeDpi) {
            Run("native-dpi", NativeDpi);
            return;
        }
        Run("bridge-inputs", BridgeInputs);
        Run("terminal-groups", Groups);
        Run("source-identities", Identities);
        Run("host-scope-identities", HostScopes);
        Run("anonymous-rows", Anonymous);
        Run("terminal-summaries", Summaries);
        Run("restore-latest-and-input", Restore);
        Run("close-path", ClosePath);
        Run("layout-normal", delegate(Form form) { Layout(form, false); });
        Run("layout-controlled-150-percent", delegate(Form form) { Layout(form, true); });
        Run("hook-terminal-groups", HookGroups);
        Run("hook-capacity-and-clear", HookCapacity);
        Run("layout-native-refresh", NativeRefreshLayout);
        Run("approved-desktop", ApprovedDesktop);
        Run("desktop-actions", DesktopActions);
        Run("copy-and-row-identity", CopyAndRows);
    }
}
`;

test("single-window controls filter SIMULATED snapshots and close hidden owned forms", {
  skip: process.platform !== "win32" ? "requires Windows WinForms and the fixed system C# compiler" : false
}, async t => {
  const root = process.env.SystemRoot;
  assert.ok(root && path.isAbsolute(root));
  let compiler;
  for (const framework of ["Framework64", "Framework"]) {
    const candidate = path.join(root, "Microsoft.NET", framework, "v4.0.30319", "csc.exe");
    try { await access(candidate); compiler = candidate; break; } catch {}
  }
  assert.ok(compiler, "fixed system C# compiler must exist");
  const cache = path.join(project, ".cache");
  await mkdir(cache, { recursive: true });
  const resolvedCache = await realpath(cache);
  assert.equal(path.relative(await realpath(project), resolvedCache), ".cache");
  const directory = await mkdtemp(path.join(resolvedCache, "owned-single-window-controls-"));
  const owned = await realpath(directory);
  const isOwned = value =>
    /^owned-single-window-controls-[^\\/]+$/.test(path.relative(resolvedCache, value));
  assert.ok(isOwned(owned));
  try {
    const source = path.join(owned, "Probe.cs");
    const executable = path.join(owned, "Probe.exe");
    await writeFile(source, probeSource, "utf8");
    const compiled = spawnSync(compiler, [
      "/nologo", "/target:exe", "/langversion:5", "/codepage:65001", "/main:Probe",
      "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
      "/reference:System.Web.Extensions.dll", `/out:${executable}`,
      path.join(project, "src", "status-window", "AgentStatusWindow.cs"), source
    ], { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024 });
    assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stdout + compiled.stderr);
    for (const language of ["en", "zh-CN"]) {
      await t.test(language, async t => {
        const run = spawnSync(executable, [language], {
          env: { ...process.env, ATC_UI_LANGUAGE: language },
          encoding: "utf8", windowsHide: true, timeout: 10000, maxBuffer: 256 * 1024
        });
        assert.equal(run.status, 0, run.error?.message ?? run.stderr);
        const outputLines = run.stdout.trim().split(/\r?\n/);
        assert.equal(outputLines.filter(line => line === 'ATC_WINDOW_USER_CLOSED_V1').length, 1);
        const results = outputLines.filter(line => line !== 'ATC_WINDOW_USER_CLOSED_V1').map(line => JSON.parse(line));
        assert.deepEqual(results.map(result => result.scenario), scenarios);
        for (const result of results)
          await t.test(result.scenario, () => assert.deepEqual(result.errors, []));
        await t.test("native-dpi", () => {
          const run = spawnSync(executable, [language, "native-dpi"], {
            env: { ...process.env, ATC_UI_LANGUAGE: language },
            encoding: "utf8", windowsHide: true, timeout: 10000
          });
          assert.equal(run.status, 0, run.error?.message ?? run.stderr);
          assert.deepEqual(JSON.parse(run.stdout), { scenario: "native-dpi", errors: [] });
        });
      });
    }
  } finally {
    assert.equal(await realpath(cache), resolvedCache);
    const current = await realpath(directory);
    assert.equal(current, owned);
    assert.ok(isOwned(current));
    await rm(current, { recursive: true, force: true });
  }
});
