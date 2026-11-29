import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createNativeRenderer } from "../src/status-window.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const at = "2026-11-13T12:34:56.000Z";
const uuid = index => `12345678-1234-1234-1234-${String(index).padStart(12, "0")}`;
const exactError = message => error => error instanceof Error && error.message === message;
const restoreLanguage = value => {
  if (value === undefined) delete process.env.ATC_UI_LANGUAGE;
  else process.env.ATC_UI_LANGUAGE = value;
};

test("invalid explicit languages reject before mode and native setup", async () => {
  const previous = process.env.ATC_UI_LANGUAGE;
  try {
    process.env.ATC_UI_LANGUAGE = "en";
    for (const language of [null, "", "EN", "zh-cn", "en-US", " en", 1, false, {}, []]) {
      await assert.rejects(
        createNativeRenderer({ onClose() {}, mode: "invalid", language }),
        exactError("STATUS_WINDOW_INVALID_LANGUAGE"), JSON.stringify(language)
      );
    }
  } finally { restoreLanguage(previous); }
});

test("omitted language rejects unsupported environment before native setup", async () => {
  const previous = process.env.ATC_UI_LANGUAGE;
  try {
    for (const language of ["", "EN", "zh", "en-US", "zh-CN "]) {
      process.env.ATC_UI_LANGUAGE = language;
      await assert.rejects(
        createNativeRenderer({ onClose() {}, mode: "invalid" }),
        exactError("STATUS_WINDOW_INVALID_LANGUAGE"), JSON.stringify(language)
      );
    }
  } finally { restoreLanguage(previous); }
});

test("supported explicit overrides and omitted defaults reach mode validation without launching", async () => {
  const previous = process.env.ATC_UI_LANGUAGE;
  const rejectsMode = options => assert.rejects(
    createNativeRenderer({ onClose() {}, mode: "invalid", ...options }),
    exactError("STATUS_WINDOW_INVALID_MODE")
  );
  try {
    process.env.ATC_UI_LANGUAGE = "unsupported";
    for (const language of ["en", "zh-CN"]) await rejectsMode({ language });
    for (const language of ["en", "zh-CN"]) {
      process.env.ATC_UI_LANGUAGE = language;
      await rejectsMode({});
    }
    delete process.env.ATC_UI_LANGUAGE;
    await rejectsMode({});
  } finally { restoreLanguage(previous); }
});

function fixtures() {
  const multi = {
    kind: "multi_chat", version: 1, generatedAt: at, displayRequest: 0,
    capacity: { maxSessions: 16, full: false },
    sessions: ["waiting", "tool_running", "unknown", "ended"].map((status, index) => ({
      sessionId: uuid(index + 1), project: `SIMULATED Project ${index}`, status,
      turnId: uuid(10), source: "hook", lastSeen: at,
      toolName: "server.tool:read", toolUseId: "call_simulated_123",
      history: [{ event: "PostToolUse", at, toolName: "server.tool:read",
        toolUseId: "call_simulated_123" }]
    }))
  };
  const updated = structuredClone(multi);
  updated.sessions[1].project = "SIMULATED Renamed second";
  updated.sessions[1].status = "idle";
  updated.sessions[1].lastSeen = "2026-11-13T12:35:56.000Z";
  const current = {
    taskLabel: "SIMULATED Review native language rendering and preserve user labels".padEnd(80, "X"),
    selectedCapabilityName: "SIMULATED Native language rendering verification capability".padEnd(80, "X"),
    actualCapabilityName: "SIMULATED Actual native language rendering verification capability".padEnd(80, "X"),
    switchFromName: "SIMULATED Previous native language rendering verification capability".padEnd(80, "X"),
    state: "waiting", reason: "permission_required", quality: "meets_requirement",
    matchesSelection: true, startedAt: at, endedAt: at, cancelledAt: null
  };
  const host = {
    source: "codex-observer", state: "returned", capabilityId: "codex.native.mcp",
    serverName: "simulation", toolName: "server.tool:read", callId: uuid(20),
    threadId: uuid(21), turnId: null, scope: "thread_tail", ordering: "unknown",
    at, receivedAt: at, startedAt: at, completedAt: at, durationMs: null
  };
  const advisor = {
    displayMode: "advisor", current, hostCurrent: null,
    observer: { state: "observing", threadId: uuid(21), lastReadAt: at,
      lastErrorCode: null, cleanupFailed: false,
      coverage: { turnCount: 1, raw: { available: true, truncated: false, unscopedItems: 1 } } },
    history: [host, { ...host, callId: uuid(22), durationMs: 1234 }]
  };
  return { multi, updated, advisor, desktop: { ...advisor, displayMode: "desktop", hostCurrent: host } };
}

const probeSource = String.raw`
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;
internal static class Probe {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    static bool English;
    static Dictionary<string, object> Data;
    static List<string> Errors;
    static string L(string en, string zh) { return English ? en : zh; }
    static object Field(object owner, string name) { return owner.GetType().GetField(name, Private).GetValue(owner); }
    static T ControlField<T>(object owner, string name) { return (T)Field(owner, name); }
    static void Check(bool ok, string message) { if (!ok) Errors.Add(message); }
    static void Has(string text, string pattern, string message) {
        Check(Regex.IsMatch(text, pattern, RegexOptions.IgnoreCase | RegexOptions.Singleline), message);
    }
    static Form New(Type type) { return (Form)Activator.CreateInstance(type, true); }
    static void Dispose(Form form) {
        if (form == null) return;
        FieldInfo field = form.GetType().GetField("timer", Private);
        if (field != null) { Timer timer = (Timer)field.GetValue(form); timer.Stop(); timer.Dispose(); }
        form.Dispose();
    }
    static void Apply(Form form, object value) {
        object snapshot = Json.DeserializeObject(Json.Serialize(value));
        if (form is MultiChatWindow) {
            snapshot = MultiChatWindow.ParseSnapshot(Json.Serialize(value));
            Check(snapshot != null, "multi fixture passes actual parser");
        }
        form.GetType().GetField("latest", Private).SetValue(form, snapshot);
        form.GetType().GetMethod("ApplyLatest", Private).Invoke(form, null);
    }
    static string All(Control control) {
        StringBuilder text = new StringBuilder(control.Text + "\n");
        foreach (Control child in control.Controls) text.Append(All(child));
        return text.ToString();
    }
    static void Fits(Control control) {
        if (control.Text.Length == 0) return;
        int chrome = control is CheckBox || control is RadioButton ? 24 : control is Button ? 12 : 0;
        int width = Math.Max(1, control.ClientSize.Width - control.Padding.Horizontal - chrome);
        Size needed = TextRenderer.MeasureText(control.Text, control.Font, new Size(width, Int32.MaxValue),
            TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
        Check(needed.Height <= control.ClientSize.Height - control.Padding.Vertical,
            "text fits " + control.GetType().Name + ": " + control.Text);
    }
    static IEnumerable<Control> Descendants(Control parent) {
        foreach (Control child in parent.Controls) {
            yield return child;
            foreach (Control nested in Descendants(child)) yield return nested;
        }
    }
    static void ReachDetails(Form form, Panel page, TextBox text) {
        Check(page.AutoScroll, "narrow expanded tab has outer scrolling");
        page.ScrollControlIntoView(text);
        Check(text.Height >= text.Font.Height * 4 && text.ScrollBars == ScrollBars.Both,
            "detail viewport retains both scrollbars");
        Check(page.AutoScrollMinSize.Height >= text.Bottom, "expanded detail bottom reachable " + page.AutoScrollMinSize.Height + ":" + text.Bottom + ":" + page.AutoScrollPosition.Y);
        Check(text.Width > SystemInformation.VerticalScrollBarWidth * 3, "detail horizontal viewport reachable");
    }
    static Panel DetailHost(Form form) { return ControlField<Panel>(form, "activeDetail"); }
    static ComboBox Selector(Form form) { return ControlField<ComboBox>(form, "sessionSelector"); }
    static ListBox List(Form form) { return ControlField<ListBox>(form, "sessionList"); }
    static void Visuals(Form form) {
        Check(form.FormBorderStyle != FormBorderStyle.None, "system title bar retained");
        foreach (Control c in Descendants(form)) {
            RadioButton radio = c as RadioButton;
            Button button = c as Button;
            if (radio != null) Check(radio.Appearance == Appearance.Button && radio.FlatStyle == FlatStyle.Flat,
                "native segmented view switch");
            if (button != null) Check(button.FlatStyle == FlatStyle.Flat && !button.UseVisualStyleBackColor,
                "explicit flat button palette");
        }
        form.GetType().GetMethod("ApplyPalette", Private).Invoke(form, new object[] { false });
        Check(form.BackColor == (form is AgentStatusWindow ? Color.White : Color.FromArgb(243, 245, 248)), "light canvas");
        if (form is AgentStatusWindow) {
            var close = ControlField<Button>(form, "closeWindow");
            var expand = ControlField<Button>(form, "expand");
            Check(close.ForeColor == Color.White && close.BackColor.B > close.BackColor.R,
                "standalone primary close has a filled blue surface");
            var top = ControlField<CheckBox>(form, "top");
            var hide = ControlField<CheckBox>(form, "hideEnded");
            var history = ControlField<TextBox>(form, "history");
            Check(form.GetNextControl(top, true) == hide && form.GetNextControl(hide, true) == expand &&
                form.GetNextControl(expand, true) == close && form.GetNextControl(close, true) == ControlField<Panel>(form, "timeline") &&
                history.TabIndex > ControlField<Button>(form, "details").TabIndex &&
                top.Left < hide.Left && hide.Left < expand.Left && expand.Left < close.Left,
                "footer follows visual and keyboard order into history");
        } else {
            Check(Descendants(form).OfType<ListBox>().Any() && Descendants(form).OfType<ComboBox>().Any(),
                "real native session list and compact selector");
        }
        if (form is AgentStatusWindow) {
            Label task = ControlField<Label>(form, "task");
            Label status = ControlField<Label>(form, "status");
            Label capabilities = ControlField<Label>(form, "capabilities");
            Panel divider = ControlField<Panel>(form, "callRule");
            Check(task.Bottom <= capabilities.Top && task.Parent.Bottom < divider.Top &&
                divider.Bottom < status.Top, "headline and secondary details separated from observation metadata");
            Check(task.Font.Bold && task.Font.Size >= 15 && !status.Font.Bold,
                "headline dominates the observation metadata");
            foreach (string name in new string[] { "task", "capabilities", "status", "elapsed", "observer" }) {
                Label label = ControlField<Label>(form, name);
                Check(label.Parent.ClientRectangle.Contains(label.Bounds), "card contains " + name);
                Check(label.BackColor == (label.Parent == form ? Color.White : Color.FromArgb(239, 246, 255)),
                    "approved surface " + name);
            }
            Check(ControlField<Button>(form, "expand").Height == 34, "footer uses the logical action height");
        } else {
            var pages = DetailHost(form).Controls;
            foreach (Panel page in pages) {
                TextBox details = (TextBox)page.Controls["details"];
                Label heading = (Label)page.Controls["heading"];
                TextBox summary = (TextBox)page.Controls["summary"];
                Check(page.Controls["sessionIdentity"].Text == ((string)page.Tag).Substring(24) &&
                    !page.Controls["sessionIdentity"].Font.Bold, "secondary identity identifies the session");
                Check(page.Controls["toolOverview"].Text == "server.tool:read", "overview presents the actual fixture tool");
                Has(details.Text, L("Task: Unknown", "任务：未知"), "expanded details retain honest task state");
                Has(details.Text, L("Actual adoption: Unknown", "实际采用：未知"), "expanded details retain honest adoption state");
                Has(summary.Text, L("Assistant communication:", "助手通信："), "independent bridge summary");
                Has(summary.Text, L("Current Agent reference:", "当前 Agent 引用："), "independent reference summary");
                Check(page.Controls["hookBadge"].Text.StartsWith("Hook · "), "independent Hook status badge");
                Check(page.Controls["toolOverview"].Font.Bold && !summary.Font.Bold,
                    "task hierarchy separated from source evidence");
                Check(summary.ReadOnly && summary.TabStop && summary.AccessibleName.Contains((string)page.Tag),
                    "copyable summary has unique session name");
                Check(!summary.Bounds.IntersectsWith(details.Bounds), "summary and details separated");
                Check(heading.Font.Bold && heading.Text == page.AccessibleName, "session heading uses actual project");
                Check(details.ReadOnly && details.TabStop, "details remain selectable and keyboard accessible");
                Check(!heading.Bounds.IntersectsWith(details.Bounds), "heading and details do not overlap");
                Check(details.BackColor == Color.White, "white session surface");
            }
        }
        form.GetType().GetMethod("ApplyPalette", Private).Invoke(form, new object[] { true });
        Check(form.BackColor == SystemColors.Control, "high contrast canvas uses system palette");
        CheckSystemPalette(form);
        if (form is AgentStatusWindow) {
            var close = ControlField<Button>(form, "closeWindow");
            Check(close.BackColor == SystemColors.Control && close.ForeColor == SystemColors.ControlText,
                "high contrast close returns to system colors");
        }
        form.GetType().GetMethod("ApplyPalette", Private).Invoke(form, new object[] { SystemInformation.HighContrast });
    }
    static void CheckSystemPalette(Control parent) {
        foreach (Control control in parent.Controls) {
            if (control is Label || control is TextBox) {
                Color background = control.Name == "toolbarTitle" || control.Name == "toolbarEvidence"
                    ? control.Parent.BackColor : SystemColors.Window;
                Check(control.BackColor == background && control.ForeColor == SystemColors.WindowText,
                    "high contrast readable surface " + control.GetType().Name);
            }
            CheckSystemPalette(control);
        }
    }
    static void FitDescendants(Control parent) {
        foreach (Control control in parent.Controls) {
            if ((control is Label || control is Button || control is CheckBox) && control.Height > 0) Fits(control);
            FitDescendants(control);
        }
    }
    static void SingleFits(Form form) {
        form.PerformLayout();
        FitDescendants(form);
    }
    static void VerifySelectionPaint(Form form, ListBox list) {
        MethodInfo palette = form.GetType().GetMethod("ApplyPalette", Private);
        MethodInfo draw = typeof(ListBox).GetMethod("OnDrawItem", Private);
        foreach (bool highContrast in new bool[] { false, true }) {
            palette.Invoke(form, new object[] { highContrast });
            using (var bitmap = new Bitmap(list.Width, list.ItemHeight))
            using (var graphics = Graphics.FromImage(bitmap)) {
                draw.Invoke(list, new object[] { new DrawItemEventArgs(graphics, list.Font,
                    new Rectangle(Point.Empty, bitmap.Size), list.SelectedIndex, DrawItemState.Selected) });
                Check(bitmap.GetPixel(list.Parent.Controls.OfType<Label>().Single().Padding.Left - 3, 5).ToArgb() ==
                    (highContrast ? SystemColors.Highlight : Color.FromArgb(218, 232, 249)).ToArgb(),
                    "selected native row paints the expected palette");
            }
        }
    }
    static void Multi() {
        Form form = New(typeof(MultiChatWindow));
        try {
            string initial = All(form);
            Has(form.Text, L("Multi-chat status", "多聊天状态"), "multi title");
            foreach (string caption in English
                ? new string[] { "Tab view", "Tiled view", "Always on top" }
                : new string[] { "标签视图", "并排视图", "置顶" })
                Has(initial, Regex.Escape(caption), "multi caption " + caption);
            Has(initial, L("waiting.*(chat|event)", "等待聊天事件"), "empty instructions");
            Has(initial, L("Hook.*not.*(authentication|identity|permission)", "Hook.*不作为身份认证或权限依据"), "metadata boundary");
            Apply(form, Data["multi"]);
            var pages = DetailHost(form).Controls;
            Check(pages.Count == 4, "four simulated sessions rendered");
            foreach (Panel page in pages) {
                TextBox detail = (TextBox)page.Controls["details"];
                Check(detail.AccessibleName != null && detail.AccessibleName.Contains((string)page.Tag) &&
                    detail.AccessibleName.Contains(page.Text), "unique current session detail accessible name");
                Check(page.Controls.Count >= 3, "summary separated from copyable event details");
            }
            foreach (Control container in new Control[] { pages[0], ControlField<FlowLayoutPanel>(form, "tiles").Controls[0] }) {
                TextBox detail = (TextBox)container.Controls["details"];
                Check(detail.Height == 0, "details default collapsed in both views");
                Button toggle = null;
                foreach (Control child in container.Controls) if (child is Button) toggle = (Button)child;
                Check(toggle != null, "explicit detail toggle in both views");
                if (toggle == null) continue;
                Check(toggle.Text == L("View details", "查看详情"), "localized collapsed caption");
                string preserved = detail.Text;
                for (int click = 0; click < 2; click++) {
                    toggle.GetType().GetMethod("OnClick", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(toggle, new object[] { EventArgs.Empty });
                    Check((detail.Height > 0) == (click == 0), "actual toggle changes detail access");
                    Check(toggle.Text == (click == 0 ? L("Hide details", "隐藏详情") : L("View details", "查看详情")), "localized toggle state");
                    Check(detail.Text == preserved && detail.ReadOnly && detail.ScrollBars == ScrollBars.Both, "full selectable scrollable detail retained");
                }
            }
            string[] states = English ? new string[] { "waiting", "tool", "unknown", "ended" }
                : new string[] { "等待审批", "工具调用中", "状态未知", "已结束" };
            for (int i = 0; i < 4; i++) {
                Has(pages[i].Text, states[i], "session human state " + i);
                string details = All(pages[i]);
                foreach (string raw in new string[] { "SIMULATED Project " + i, "server.tool:read",
                    "call_simulated_123", "PostToolUse", "2026-11-13T12:34:56.000Z",
                    "12345678-1234-1234-1234-" + (i + 1).ToString("D12") })
                    Check(details.Contains(raw), "preserved metadata " + raw);
                Has(details, L("unknown", "未知"), "unknown task remains honest");
                Has(details, L("returned.*not.*success", "已返回，不代表成功"), "returned boundary");
            }
            Dictionary<string, object> bridge = new Dictionary<string, object> {
                { "threadId", "12345678-1234-1234-1234-000000000099" }, { "instanceCount", 2 },
                { "state", "multiple" }, { "lastConfirmedAt", "2026-11-13T12:34:56.000Z" },
                { "referenceState", "unverified" }, { "lastReferenceAt", null }
            };
            Dictionary<string, object> v2 = (Dictionary<string, object>)Data["multi"];
            v2["version"] = 2; v2["bridges"] = new object[] { bridge };
            Apply(form, v2);
            Check(pages.Count == 5, "SIMULATED bridge-only thread appears");
            v2["bridgeCapacityFull"] = true; Apply(form, v2);
            Has(ControlField<Label>(form, "capacity").Text,
                L("Connection status capacity", "连接状态容量不足，部分聊天可能未显示"), "bridge capacity visible independently");
            v2.Remove("bridgeCapacityFull");
            Has((string)List(form).Items[4], L("Project unknown.*000000000099.*No Hook record",
                "项目未知.*000000000099.*无 Hook 记录"), "bridge-only identity and source in session list");
            string bridgeText = All(pages[4]);
            Has(bridgeText, L("multiple instances", "多个实例"), "SIMULATED competing bridges explicit");
            Has(bridgeText, L("no Hook record", "无 Hook 记录"), "SIMULATED no invented events");
            Has(bridgeText, L("reference.*pending verification", "引用.*待核验"), "SIMULATED independent reference");
            v2.Remove("bridges"); v2["version"] = 1; Apply(form, v2);
            form.Size = form.MinimumSize;
            form.PerformLayout();
            Visuals(form);
            FlowLayoutPanel tiles = ControlField<FlowLayoutPanel>(form, "tiles");
            tiles.PerformLayout();
            foreach (Control tile in tiles.Controls) {
                Check(tile.Width > 0 && tile.Height > 0, "narrow tile has usable bounds");
                foreach (Control child in tile.Controls)
                    Check(tile.ClientRectangle.Contains(child.Bounds), "narrow tile contains " + child.GetType().Name);
            }
            List(form).SelectedIndex = 1;
            Panel selected = (Panel)pages[1];
            Check(Selector(form).SelectedIndex == 1, "list synchronizes compact selector");
            Selector(form).SelectedIndex = 2;
            Check(List(form).SelectedIndex == 2, "compact selector synchronizes list");
            Selector(form).SelectedIndex = 1;
            TextBox text = (TextBox)selected.Controls["details"];
            Button selectedToggle = null;
            foreach (Control child in selected.Controls) if (child is Button) selectedToggle = (Button)child;
            selectedToggle.GetType().GetMethod("OnClick", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(selectedToggle, new object[] { EventArgs.Empty });
            text.Select(3, 5);
            Apply(form, Data["updated"]);
            Check(Selector(form).SelectedIndex == 1 && List(form).SelectedIndex == 1 &&
                ControlField<Panel>(form, "selectedDetail") == selected, "selected session retained after refresh");
            var tiled = ControlField<RadioButton>(form, "tileMode");
            Descendants(form).OfType<RadioButton>().Single(r => r != tiled).Checked = true;
            tiled.Checked = true;
            Check(Selector(form).SelectedIndex == 1 && ControlField<Panel>(form, "selectedDetail") == selected,
                "view mode switch preserves selection");
            Check(text.Height > 0 && ((TextBox)pages[0].Controls["details"]).Height == 0,
                "refresh retains independent expansion per chat");
            Check(((TextBox)ControlField<FlowLayoutPanel>(form, "tiles").Controls[1].Controls["details"]).Height == 0,
                "tab expansion does not expand tile");
            ReachDetails(form, selected, text);
            foreach (float factor in new float[] { 1F, 1.5F, 2F }) {
                Form scaled = New(typeof(MultiChatWindow));
                try {
                    scaled.AutoScaleMode = AutoScaleMode.None;
                    Apply(scaled, Data["updated"]);
                    scaled.Scale(new SizeF(factor, factor));
                    scaled.Font = new Font(scaled.Font.FontFamily, scaled.Font.Size * factor);
                    scaled.MinimumSize = Size.Empty;
                    scaled.Size = new Size(600, 420);
                    var page = (Panel)DetailHost(scaled).Controls[1]; Selector(scaled).SelectedIndex = 1;
                    var toggle = page.Controls.OfType<Button>().Single();
                    toggle.GetType().GetMethod("OnClick", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(toggle, new object[] { EventArgs.Empty });
                    var tiledMode = ControlField<RadioButton>(scaled, "tileMode");
                    var tabMode = Descendants(scaled).OfType<RadioButton>().Single(r => r != tiledMode);
                    var list = List(scaled);
                    var selector = Selector(scaled);
                    Panel browser = ControlField<Panel>(scaled, "sessionBrowser");
                    Panel host = DetailHost(scaled);
                    var tileHost = ControlField<FlowLayoutPanel>(scaled, "tiles");
                    using (Panel viewport = new Panel()) {
                        viewport.Font = scaled.Font;
                        viewport.Controls.Add(browser.Parent);
                        tabMode.Checked = true;
                        foreach (Size size in new Size[] { new Size(600, 420), new Size(779, 300), new Size(780, 300), new Size(1000, 800), new Size(600, 420) }) {
                            viewport.Size = new Size((int)(size.Width * factor), (int)(size.Height * factor));
                            viewport.PerformLayout();
                            browser.PerformLayout();
                            bool wide = size.Width >= 780;
                            Check(list.Visible == wide && selector.Visible == !wide,
                                "native picker switches at 780 logical pixels");
                            Check(page.Visible && !host.Controls[0].Visible && host.Width > 0,
                                "only the active session is presented");
                            Check(wide ? list.Right < host.Left : selector.Bottom <= host.Top,
                                "selector and active detail have distinct viewports");
                            Check(selector.SelectedIndex == 1 && list.SelectedIndex == 1,
                                "resize preserves the selector values");
                            Check(selector.TabStop && list.TabStop &&
                                browser.GetNextControl(selector, true) != null &&
                                page.GetNextControl(page.Controls["toolOverview"], true) == page.Controls["summary"],
                                "native picker and copyable source evidence participate in tab traversal");
                            ReachDetails(scaled, page, (TextBox)page.Controls["details"]);
                        }
                        tiledMode.Checked = true;
                        Check(tileHost.Visible && !browser.Visible && tileHost.Controls.Count == 4, "four tiled cards presented");
                        foreach (Control card in tileHost.Controls) {
                            Check(card.Left >= 0 && card.Right <= tileHost.ClientSize.Width &&
                                card.Height >= card.Controls["summary"].Bottom, "tiled card contains source text");
                        }
                        tabMode.Checked = true;
                        Check(page.Visible && selector.SelectedIndex == 1, "switch back restores active detail");
                        VerifySelectionPaint(scaled, list);
                    }
                } finally { Dispose(scaled); }
            }
            Check(text.SelectionStart == 3 && text.SelectionLength == 5, "text selection retained");
            Check(text.Text.Contains("12:35:56"), "second snapshot actually rendered");
            Check(text.AccessibleName != null && text.AccessibleName.Contains(selected.Text) &&
                text.AccessibleName.Contains((string)selected.Tag) &&
                !text.AccessibleName.Contains("SIMULATED Project 0"), "refresh never shares first session name");
            var updated = (Dictionary<string, object>)Data["updated"];
            var remaining = new Dictionary<string, object>(updated);
            var rows = (object[])updated["sessions"];
            remaining["sessions"] = rows.Skip(1).ToArray();
            Apply(form, remaining);
            Check(Selector(form).SelectedIndex == 0 && ControlField<Panel>(form, "selectedDetail") == selected,
                "removing an earlier row retains the same selected session");
            remaining["sessions"] = rows.Skip(2).ToArray();
            Apply(form, remaining);
            Check(Selector(form).SelectedIndex == 0 && ControlField<Panel>(form, "selectedDetail") != selected,
                "removing the selected session falls back to an available session");
            remaining["sessions"] = new object[0];
            Apply(form, remaining);
            Check(List(form).Items.Count == 0 && Selector(form).SelectedIndex == -1 && pages.Count == 0,
                "empty update clears both selectors and active detail");
        } finally { Dispose(form); }
    }
    static void Single(float scale) {
        Form form = New(typeof(AgentStatusWindow));
        try {
            Has(form.Text, L("Agent task status", "Agent 任务状态"), "single title");
            Has(All(form), L("Unknown", "未知"), "startup unknown");
            Has(All(form), L("Always on top", "置顶"), "single top caption");
            Button expand = ControlField<Button>(form, "expand");
            Has(expand.Text, L("Expand history", "展开记录"), "expand caption");
            Visuals(form);
            IntPtr handle = form.Handle;
            form.GetType().GetMethod("ApplyDpi", Private).Invoke(form, new object[] { (int)(scale * 96F) });
            Check(form.Font.Unit == GraphicsUnit.Pixel && form.Font.Size == 13F * scale &&
                expand.Height == (int)(34 * scale), "fonts and geometry use a single 96 DPI baseline");
            Dictionary<string, object> advisor = (Dictionary<string, object>)Data["advisor"];
            Dictionary<string, object> current = (Dictionary<string, object>)advisor["current"];
            Apply(form, advisor);
            Has(All(form), L("communication.*no record", "助手通信.*无记录"), "SIMULATED old input no bridge");
            advisor["bridge"] = new Dictionary<string, object> {
                { "state", "responsive" }, { "lastConfirmedAt", "2026-11-13T12:34:56.000Z" },
                { "referenceState", "unverified" }, { "lastReferenceAt", null }
            };
            Apply(form, advisor);
            Has(All(form), L("communication.*recent response", "助手通信.*最近响应"), "SIMULATED communication evidence");
            Has(All(form), L("reference.*pending verification", "引用.*待核验"), "SIMULATED communication does not verify reference");
            string status = ControlField<Label>(form, "status").Text;
            Has(status, L("Agent.*report.*waiting.*permission", "Agent自报.*等待.*等待许可"), "advisor waiting reason and source");
            Has(status, L("meets|requirements? met", "符合要求"), "positive quality");
            foreach (string key in new string[] { "taskLabel", "selectedCapabilityName", "actualCapabilityName" })
                Check(All(form).Contains((string)current[key]), "unchanged long user label " + key);
            SingleFits(form);
            current["quality"] = "does_not_meet"; current["matchesSelection"] = false;
            current["state"] = "cancelled"; current["reason"] = "user_cancelled"; current["cancelledAt"] = "2026-11-13T12:34:56.000Z";
            Apply(form, advisor);
            status = ControlField<Label>(form, "status").Text;
            Has(status, L("not.*meet|doesn.t.*meet", "不符合要求"), "negative quality");
            Has(status, L("cancel.*not.*host.*interrupt", "曾记录取消（不代表宿主中断）"), "cancellation boundary");
            SingleFits(form);
            current["quality"] = "not_assessed"; Apply(form, advisor);
            Has(ControlField<Label>(form, "status").Text, L("not.*assess|unassessed|not.*evaluat", "未评价"), "unassessed quality");
            Rectangle area = Screen.FromControl(form).WorkingArea;
            form.Location = new Point(
                Math.Max(area.Left, Math.Min(area.Right - form.Width, area.Right)),
                Math.Max(area.Top, Math.Min(area.Bottom - form.Height, area.Bottom)));
            expand.GetType().GetMethod("OnClick", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(expand, new object[] { EventArgs.Empty });
            Check(form.Bounds.Left >= area.Left && form.Bounds.Top >= area.Top &&
                form.Bounds.Right <= area.Right && form.Bounds.Bottom <= area.Bottom,
                "expanded outer frame fits working area");
            TextBox expandedHistory = ControlField<TextBox>(form, "history");
            Check(expandedHistory.ClientSize.Height > 0 && expandedHistory.ClientSize.Width > 0,
                "expanded history has positive client size");
            Has(expand.Text, L("Collapse", "收起"), "collapse caption");
            string history = ControlField<TextBox>(form, "history").Text;
            Has(history, L("returned.*not.*success", "已返回不代表成功"), "history returned boundary");
            Has(history, L("source.*duration.*unknown", "源持续时间：未知"), "unknown source duration");
            Check(history.Contains("1234 ms"), "known history source duration");
            TextBox records = ControlField<TextBox>(form, "history"); records.Select(3, 5);
            Apply(form, Data["desktop"]);
            Check(records.SelectionStart == 3 && records.SelectionLength == 5, "single history selection retained");
            Check(ControlField<Label>(form, "identity").Text.EndsWith("000000000021"),
                "desktop identity uses the validated observer UUID suffix");
            var observed = (Dictionary<string, object>)((Dictionary<string, object>)Data["desktop"])["observer"];
            object suppliedId = observed["threadId"];
            observed["threadId"] = "SIMULATED_INVALID_ID";
            Apply(form, Data["desktop"]);
            Check(ControlField<Label>(form, "identity").Text == "", "malformed identity is omitted");
            observed["threadId"] = suppliedId;
            Apply(form, Data["desktop"]);
            Has(ControlField<Label>(form, "status").Text, L("host", "真实宿主观察"), "desktop source");
            Has(ControlField<Label>(form, "callState").Text, L("^Returned$", "^已返回$"), "desktop returned badge");
            Check(ControlField<Label>(form, "task").Text == "server.tool:read", "real tool is the headline");
            Has(ControlField<Label>(form, "elapsed").Text, L("unknown", "未知"), "desktop unknown duration");
            foreach (string raw in new string[] { "simulation", "server.tool:read", "12345678-1234-1234-1234-000000000020" })
                Check(All(form).Contains(raw), "desktop metadata preserved " + raw);
            Dictionary<string, object> desktop = (Dictionary<string, object>)Data["desktop"];
            object legacyCard = desktop["current"];
            desktop["current"] = new Dictionary<string, object> {
                { "taskLabel", "SIMULATED adoption detail" }, { "state", "succeeded" },
                { "selectedCapabilityId", "simulated_selected" }, { "selectedCapabilityName", "SIMULATED selected tool" },
                { "actualCapabilityId", "simulated_actual" }, { "actualCapabilityName", "SIMULATED actual tool" },
                { "reason", "unknown" }, { "quality", "meets_requirement" }, { "matchesSelection", false }
            };
            desktop["adoptionIpcAuthenticated"] = false;
            Apply(form, desktop);
            string adoption = records.Text;
            Has(adoption, L("No user feedback yet", "尚无用户反馈"), "missing human feedback");
            ((Dictionary<string, object>)desktop["current"])["userVerdict"] = "does_not_meet";
            Apply(form, desktop);
            Has(records.Text, L("User feedback .*relayed by Agent.*Does not meet", "用户反馈.*由 Agent 转述.*不符合要求"), "user feedback can disagree with the Agent");
            string heading = ControlField<Label>(form, "timelineHeading").Text;
            Has(heading, L("Agent quality.*Meets requirements", "Agent 自评.*符合要求"), "expanded summary includes the Agent verdict");
            Has(heading, L("User feedback .*relayed by Agent.*Does not meet", "用户反馈.*由 Agent 转述.*不符合要求"), "expanded summary includes the relayed verdict");
            Has(adoption, L("Agent self-report.*local IPC is unauthenticated", "Agent 自报.*本机 IPC 未认证"), "local unauthenticated Agent source");
            foreach (string raw in new string[] { "SIMULATED adoption detail", "SIMULATED selected tool (simulated_selected)", "SIMULATED actual tool (simulated_actual)" })
                Check(adoption.Contains(raw), "actual native adoption details " + raw);
            Has(adoption, L("Self-reported result: Succeeded.*Quality: Meets requirements.*Matches selection: No",
                "自报结果：成功.*质量：符合要求.*采用一致：否"), "native adoption outcome, quality and mismatch");
            Check(ControlField<Label>(form, "task").Text == "server.tool:read", "Agent adoption does not replace host headline");
            desktop["current"] = legacyCard;
            desktop.Remove("adoptionIpcAuthenticated");
            ((Dictionary<string, object>)desktop["hostCurrent"])["durationMs"] = 1234;
            Apply(form, desktop);
            Check(ControlField<Label>(form, "elapsed").Text.Contains("1234 ms"), "desktop known duration");
            // SIMULATED Hook snapshot: no form is shown and no observer is started.
            Dictionary<string, object> hook = new Dictionary<string, object> {
                { "source", "host-hook" }, { "state", "returned" }, { "toolName", "SIMULATED_HOOK_TOOL" },
                { "callId", "SIMULATED_HOOK_CALL" }, { "capabilityId", "host.hook" },
                { "threadId", "SIMULATED_THREAD" }, { "turnId", "SIMULATED_TURN" },
                { "scope", "hook_thread" }, { "at", "2026-11-17T12:00:00.000Z" }
            };
            desktop["hostCurrent"] = null;
            desktop["hookCurrent"] = hook;
            desktop["history"] = new object[] { hook };
            desktop["observer"] = new Dictionary<string, object> { { "state", "unconnected" } };
            desktop["hook"] = new Dictionary<string, object> { { "state", "recent_event" }, { "lastEventAt", hook["at"] } };
            Apply(form, desktop);
            Has(ControlField<Label>(form, "status").Text, L("Host Hook.*IPC unauthenticated", "宿主 Hook.*IPC 未认证"), "Hook source boundary");
            Has(ControlField<Label>(form, "callState").Text, L("^Returned$", "^已返回$"), "Hook returned badge");
            Check(ControlField<Label>(form, "task").Text == "SIMULATED_HOOK_TOOL", "Hook tool headline");
            Check(ControlField<Label>(form, "capabilities").Text.EndsWith("SIMULATED_HOOK_CALL"), "full call id in separate field");
            Panel callRule = ControlField<Panel>(form, "callRule");
            Check(ControlField<Label>(form, "capabilities").Bottom < callRule.Top &&
                callRule.Bottom < ControlField<Label>(form, "status").Top, "Hook metadata follows divider");
            Has(ControlField<Label>(form, "observer").Text, L("Not connected", "未连接"), "independent observer stays unconnected");
            Has(ControlField<TextBox>(form, "history").Text, L("not a live connection", "不代表实时连接"), "Hook recent is not connected");
            Has(ControlField<Label>(form, "elapsed").Text, L("Unknown", "未知"), "Hook duration unknown");
            Has(ControlField<TextBox>(form, "history").Text, L("emission time, not execution", "发出时间，并非执行"), "Hook time boundary");
            SingleFits(form);
            ((Dictionary<string, object>)desktop["hook"])["state"] = "unverified";
            Apply(form, desktop);
            Has(ControlField<TextBox>(form, "history").Text, L("Awaiting verification", "待核验"), "stale Hook does not imply disconnection");
            desktop["hookCurrent"] = null;
            ((Dictionary<string, object>)desktop["hook"])["lastEventAt"] = null;
            Apply(form, desktop);
            Has(ControlField<TextBox>(form, "history").Text, L("Awaiting verification", "待核验"), "no Hook pending verification");
            Label communication = ControlField<Label>(form, "connection");
            Label reference = ControlField<Label>(form, "reference");
            Label confirmation = ControlField<Label>(form, "connection");
            Check(communication.Top == reference.Top && communication.Right < reference.Left,
                "wide evidence uses two independent columns");
            Rectangle narrow = new Rectangle(area.Left, area.Top,
                Math.Min(area.Width, (int)(450 * scale)), area.Height);
            form.GetType().GetMethod("LayoutSummaryIn", Private).Invoke(form, new object[] { narrow });
            Check(communication.Left == reference.Left && confirmation.Bottom < reference.Top,
                "narrow evidence stacks without overlap");
            Check(narrow.Contains(form.Bounds) && !form.HorizontalScroll.Visible,
                "narrow evidence keeps the outer frame and avoids horizontal scrolling");
            SingleFits(form);
        } finally { Dispose(form); }
    }
    static void Run(string scenario, Action action) {
        Errors = new List<string>();
        try { action(); } catch (Exception error) { Errors.Add(error.ToString()); }
        Console.WriteLine(Json.Serialize(new { scenario = scenario, errors = Errors }));
    }
    [STAThread] static void Main(string[] args) {
        Console.InputEncoding = new UTF8Encoding(false, true); Console.OutputEncoding = new UTF8Encoding(false);
        English = args[0] == "en";
        string original = Console.In.ReadToEnd();
        Data = (Dictionary<string, object>)Json.DeserializeObject(original);
        Run("multi", Multi);
        Data = (Dictionary<string, object>)Json.DeserializeObject(original);
        Run("single-normal", delegate { Single(1F); });
        Data = (Dictionary<string, object>)Json.DeserializeObject(original);
        Run("single-controlled-150-percent", delegate { Single(1.5F); });
        Data = (Dictionary<string, object>)Json.DeserializeObject(original);
        Run("single-controlled-200-percent", delegate { Single(2F); });
    }
}
`;

test("owned C# probes render startup languages without showing forms", {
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
  const directory = await mkdtemp(path.join(resolvedCache, "owned-native-language-"));
  const owned = await realpath(directory);
  const isOwned = value => /^owned-native-language-[^\\/]+$/.test(path.relative(resolvedCache, value));
  assert.ok(isOwned(owned));
  try {
    const source = path.join(owned, "Probe.cs"), executable = path.join(owned, "Probe.exe");
    await writeFile(source, probeSource, "utf8");
    const compiled = spawnSync(compiler, [
      "/nologo", "/target:exe", "/codepage:65001", "/main:Probe",
      "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
      "/reference:System.Web.Extensions.dll", `/out:${executable}`,
      path.join(project, "src", "MultiChatWindow.cs"),
      path.join(project, "src", "status-window", "AgentStatusWindow.cs"), source
    ], { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024 });
    assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stdout + compiled.stderr);
    for (const language of ["en", "zh-CN", undefined]) {
      await t.test(language ?? "omitted environment defaults to zh-CN", () => {
        const env = { ...process.env };
        if (language === undefined) delete env.ATC_UI_LANGUAGE;
        else env.ATC_UI_LANGUAGE = language;
        const run = spawnSync(executable, [language ?? "zh-CN"], {
          input: JSON.stringify(fixtures()), env, encoding: "utf8",
          windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024
        });
        assert.equal(run.status, 0, run.error?.message ?? run.stderr);
        const markers = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
        assert.deepEqual(markers.map(item => item.scenario),
          ["multi", "single-normal", "single-controlled-150-percent", "single-controlled-200-percent"]);
        assert.deepEqual(markers.filter(item => item.errors.length), [], JSON.stringify(markers, null, 2));
      });
    }
  } finally {
    const current = await realpath(directory);
    assert.equal(current, owned);
    assert.ok(isOwned(current));
    await rm(current, { recursive: true, force: true });
  }
});
