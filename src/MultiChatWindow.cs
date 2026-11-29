using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class MultiChatWindow : Form
{
    private static readonly bool English =
        Environment.GetEnvironmentVariable("ATC_UI_LANGUAGE") == "en";

    private static string T(string en, string zh)
    {
        return English ? en : zh;
    }

    private const int FrameLimit = 256 * 1024;
    private const long MaxSafeInteger = 9007199254740991L;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly Regex Uuid = new Regex(
        @"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z");
    private static readonly Regex Project = new Regex(
        @"\A[^\p{Cc}/\\]{1,60}\z");
    private static readonly Regex Tool = new Regex(
        @"\A[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}\z");
    private static readonly Regex ToolId = new Regex(
        @"\A[A-Za-z0-9][A-Za-z0-9_\-]{0,159}\z");
    private static readonly Regex Utc = new Regex(
        @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z\z");
    private static readonly HashSet<string> Statuses = new HashSet<string>(new string[] {
        "connected", "running", "tool_running", "waiting", "idle",
        "interrupted", "ended", "unknown"
    }, StringComparer.Ordinal);
    private static readonly HashSet<string> LifecycleEvents = new HashSet<string>(new string[] {
        "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
        "PermissionRequest", "Stop", "Interrupt", "SessionEnd"
    }, StringComparer.Ordinal);

    private readonly Panel sessionBrowser = new Panel();
    private readonly Panel sidebar = new Panel();
    private readonly Label sidebarHeading = new Label();
    private readonly ListBox sessionList = new ListBox();
    private readonly ComboBox sessionSelector = new ComboBox();
    private readonly Panel activeDetail = new Panel();
    private Panel selectedDetail;
    private bool syncingSelection;
    private bool highContrastPalette;
    private readonly FlowLayoutPanel tiles = new TilePanel();
    private readonly RadioButton tileMode = new RadioButton();
    private readonly Label empty = new Label();
    private readonly Label capacity = new Label();
    private readonly Dictionary<string, SessionView> views =
        new Dictionary<string, SessionView>(StringComparer.OrdinalIgnoreCase);
    private readonly object gate = new object();
    private Dictionary<string, object> latest;
    private bool scheduled;
    private bool closing;
    private bool userCloseAction;

    private static void Signal(string marker)
    {
        try { Console.Out.WriteLine(marker); Console.Out.Flush(); } catch { }
    }

    protected override void WndProc(ref Message message)
    {
        // Title X / Alt+F4 use SC_CLOSE; Form.Close alone carries no user intent.
        if (message.Msg == 0x112 && (message.WParam.ToInt64() & 0xFFF0) == 0xF060)
            userCloseAction = true;
        base.WndProc(ref message);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.Cancel) userCloseAction = false;
    }
    private bool activatePending;
    private long lastDisplayRequest;

    private sealed class TilePanel : FlowLayoutPanel
    {
        private bool updatingScrollBounds;

        protected override void OnLayout(LayoutEventArgs e)
        {
            base.OnLayout(e);
            if (updatingScrollBounds) return;
            updatingScrollBounds = true;
            try
            {
                // Card widths change during Layout. Recompute the scroll extent after
                // the flow engine has placed the cards in their new rows.
                AdjustFormScrollbars(AutoScroll);
            }
            finally { updatingScrollBounds = false; }
        }
    }

    private sealed class HookBadge : Label
    {
        internal bool HighContrast;

        protected override void OnPaint(PaintEventArgs e)
        {
            if (Width < 4 || Height < 4) return;
            int diameter = Math.Max(2, Math.Min(Height / 2, Width - 2));
            Color fill = HighContrast ? SystemColors.Window : Color.FromArgb(232, 240, 251);
            Color ink = HighContrast ? SystemColors.WindowText : Color.FromArgb(23, 73, 136);
            using (GraphicsPath path = new GraphicsPath())
            using (SolidBrush brush = new SolidBrush(fill))
            using (Pen pen = new Pen(ink))
            {
                path.AddArc(0, 0, diameter, diameter, 180, 90);
                path.AddArc(Width - diameter - 1, 0, diameter, diameter, 270, 90);
                path.AddArc(Width - diameter - 1, Height - diameter - 1, diameter, diameter, 0, 90);
                path.AddArc(0, Height - diameter - 1, diameter, diameter, 90, 90);
                path.CloseFigure();
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                e.Graphics.FillPath(brush, path);
                if (HighContrast) e.Graphics.DrawPath(pen, path);
            }
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, ink,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter |
                TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
        }
    }

    private sealed class SessionView
    {
        internal readonly Panel Detail = new Panel();
        internal readonly TextBox DetailText = MakeTextBox();
        internal readonly Button DetailToggle = new Button();
        internal readonly Button TileToggle = new Button();
        internal readonly Panel Tile = new Panel();
        internal readonly TextBox TileText = MakeTextBox();
        internal readonly Label DetailHeading = MakeHeading();
        internal readonly Label TileHeading = MakeHeading();
        internal readonly TextBox DetailSummary = MakeSummary();
        internal readonly TextBox TileSummary = MakeSummary();

        internal SessionView()
        {
            Detail.Padding = new Padding(20);
            Detail.AutoScroll = true;
            Detail.Controls.Add(DetailText);
            Detail.Controls.Add(DetailSummary);
            Detail.Controls.Add(DetailHeading);
            Tile.BorderStyle = BorderStyle.None;
            Tile.Size = new Size(420, 260);
            Tile.Margin = new Padding(8);
            Tile.Padding = new Padding(18);
            Tile.Controls.Add(TileText);
            Tile.Controls.Add(TileSummary);
            Tile.Controls.Add(TileHeading);
            Configure(Detail, DetailHeading, DetailSummary, DetailText, DetailToggle);
            Configure(Tile, TileHeading, TileSummary, TileText, TileToggle);
        }

        private void Configure(Control parent, Label heading, TextBox summary, TextBox detail, Button toggle)
        {
            heading.Name = "heading";
            if (parent == Detail) heading.Font = new Font(heading.Font.FontFamily, 18F, FontStyle.Bold);
            summary.Name = "summary"; detail.Name = "details";
            foreach (Control child in parent.Controls) child.Dock = DockStyle.None;
            TextBox overview = MakeSummary();
            overview.Dock = DockStyle.None;
            overview.Name = "toolOverview";
            overview.Font = new Font(heading.Font.FontFamily, 10F, FontStyle.Bold);
            parent.Controls.Add(overview);
            HookBadge badge = new HookBadge();
            badge.Name = "hookBadge";
            badge.Font = new Font(heading.Font.FontFamily, 9F, FontStyle.Bold);
            parent.Controls.Add(badge);
            Label identity = new Label();
            identity.Name = "sessionIdentity";
            parent.Controls.Add(identity);
            identity.TabIndex = 4;
            badge.TabIndex = 5;
            heading.TabIndex = 6;
            toggle.AutoSize = true;
            toggle.Text = T("View details", "查看详情");
            parent.Controls.Add(toggle);
            Panel rule = new Panel();
            rule.Name = "rule";
            parent.Controls.Add(rule);
            overview.TabIndex = 0;
            summary.TabIndex = 1;
            toggle.TabIndex = 2;
            detail.TabIndex = 3;
            bool expanded = false;
            bool arranging = false;
            Action arrange = delegate {
                if (arranging || parent.ClientSize.Width <= 0) return;
                arranging = true;
                try {
                    int gap = Math.Max(6, parent.Font.Height / 2);
                    Panel panel = (Panel)parent;
                    int scrollbar = panel.AutoScroll && !panel.VerticalScroll.Visible ?
                        SystemInformation.VerticalScrollBarWidth : 0;
                    int width = Math.Max(1, panel.ClientSize.Width - panel.Padding.Horizontal - scrollbar);
                    Point offset = panel.AutoScrollPosition;
                    int x = parent.Padding.Left + offset.X, y = parent.Padding.Top + offset.Y;
                    heading.SetBounds(x, y, width, TextRenderer.MeasureText(heading.Text, heading.Font,
                        new Size(width, Int32.MaxValue), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix).Height + gap);
                    int badgeWidth = TextRenderer.MeasureText(badge.Text, badge.Font).Width + 2 * gap;
                    badge.SetBounds(x, heading.Bottom, Math.Min(width, badgeWidth), badge.Font.Height + gap);
                    int idWidth = TextRenderer.MeasureText(identity.Text, identity.Font).Width + gap;
                    bool inlineIdentity = badge.Width + gap + idWidth <= width;
                    identity.SetBounds(inlineIdentity ? badge.Right + gap : x,
                        inlineIdentity ? badge.Top : badge.Bottom + gap / 2,
                        Math.Min(width, idWidth), badge.Height);
                    identity.TextAlign = ContentAlignment.MiddleLeft;
                    y = Math.Max(badge.Bottom, identity.Bottom) + gap;
                    int toolHeight = overview.Text.Length == 0 ? 0 : TextRenderer.MeasureText(overview.Text, overview.Font,
                        new Size(Math.Max(1, width - 8), Int32.MaxValue),
                        TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix).Height + 8;
                    overview.SetBounds(x, y, width, toolHeight);
                    overview.Visible = toolHeight != 0;
                    rule.SetBounds(x, overview.Bottom + gap, width, 1);
                    y = rule.Bottom + gap;
                    summary.SetBounds(x, y, width, TextRenderer.MeasureText(summary.Text, summary.Font,
                        new Size(Math.Max(1, width - 8), Int32.MaxValue), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix).Height + 8);
                    y = summary.Bottom + gap;
                    toggle.SetBounds(x, y, Math.Min(width, toggle.PreferredSize.Width + gap), toggle.PreferredSize.Height);
                    detail.SetBounds(x, toggle.Bottom + gap, width, expanded ? Math.Max(parent.Font.Height * 6, parent.ClientSize.Height - (toggle.Bottom - offset.Y) - gap - parent.Padding.Bottom) : 0);
                    detail.Visible = expanded;
                    if (panel.AutoScroll)
                        panel.AutoScrollMinSize = new Size(0,
                            (expanded ? detail.Bottom : toggle.Bottom) - offset.Y + parent.Padding.Bottom);
                    else
                        parent.Height = (expanded ? detail.Bottom : toggle.Bottom) + parent.Padding.Bottom;
                } finally { arranging = false; }
            };
            toggle.Click += delegate {
                expanded = !expanded;
                toggle.Text = expanded ? T("Hide details", "隐藏详情") : T("View details", "查看详情");
                toggle.AccessibleName = toggle.Text + " · " + heading.AccessibleName;
                arrange();
            };
            parent.SizeChanged += delegate { arrange(); };
            summary.TextChanged += delegate { arrange(); };
            overview.TextChanged += delegate { arrange(); };
            badge.TextChanged += delegate { arrange(); };
            identity.TextChanged += delegate { arrange(); };
            heading.TextChanged += delegate { arrange(); };
            arrange();
        }
    }

    // Keep the palette testable without changing the user's system settings.
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern int GetScrollPos(IntPtr handle, int bar);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr handle, int message, IntPtr wparam, IntPtr lparam);

    private static void PreserveText(TextBox box, string text)
    {
        if (box.Text == text) return;
        int horizontal = GetScrollPos(box.Handle, 0), vertical = GetScrollPos(box.Handle, 1);
        int start = Math.Min(box.SelectionStart, text.Length);
        int length = Math.Min(box.SelectionLength, text.Length - start);
        box.Text = text;
        box.Select(start, length);
        // EM_LINESCROLL restores both axes without moving the user's caret.
        SendMessage(box.Handle, 0xB6, new IntPtr(-GetScrollPos(box.Handle, 0)),
            new IntPtr(vertical - GetScrollPos(box.Handle, 1)));
        SendMessage(box.Handle, 0x114, new IntPtr(4 | (horizontal << 16)), IntPtr.Zero);
    }

    private static Color SurfaceColor(bool highContrast)
    {
        return highContrast ? SystemColors.Window : Color.White;
    }

    private void ApplyPalette(bool highContrast)
    {
        highContrastPalette = highContrast;
        BackColor = highContrast ? SystemColors.Control : Color.FromArgb(243, 245, 248);
        ForeColor = highContrast ? SystemColors.ControlText : Color.FromArgb(30, 41, 59);
        ApplyControlPalette(this, highContrast);
        if (!highContrast)
        {
            sidebar.BackColor = sidebarHeading.BackColor = sessionList.BackColor = Color.FromArgb(248, 249, 251);
        }
        sessionList.Invalidate();
    }

    private static void ApplyControlPalette(Control parent, bool highContrast)
    {
        foreach (Control control in parent.Controls)
        {
            bool surface = (control is Panel || control is TextBox || control is Label ||
                control is ListBox || control is ComboBox) && control.Name != "canvas";
            control.BackColor = surface ? SurfaceColor(highContrast) : parent.BackColor;
            control.ForeColor = highContrast
                ? (surface ? SystemColors.WindowText : SystemColors.ControlText)
                : Color.FromArgb(30, 41, 59);
            if (!highContrast && ((control is Label && !control.Font.Bold) || control.Name == "summary"))
                control.ForeColor = Color.FromArgb(71, 85, 105);
            if (control.Name == "toolbarTitle" || control.Name == "toolbarEvidence")
                control.BackColor = parent.BackColor;
            if (control.Name == "rule" || control.Name == "sidebarDivider")
                control.BackColor = highContrast ? SystemColors.WindowText : Color.FromArgb(222, 226, 232);
            HookBadge hookBadge = control as HookBadge;
            if (hookBadge != null)
            {
                hookBadge.HighContrast = highContrast;
                hookBadge.Invalidate();
            }
            if (control is FlowLayoutPanel)
                control.BackColor = parent.BackColor;
            if (control is Button)
            {
                control.BackColor = highContrast ? SystemColors.Control : Color.White;
                Button button = (Button)control;
                button.FlatStyle = FlatStyle.Flat;
                button.UseVisualStyleBackColor = false;
                button.FlatAppearance.BorderColor = highContrast ? SystemColors.WindowText : Color.FromArgb(212, 222, 234);
                button.FlatAppearance.MouseOverBackColor = highContrast ? SystemColors.Control : Color.FromArgb(232, 240, 250);
                button.Padding = new Padding(4, 0, 4, 0);
            }
            RadioButton segment = control as RadioButton;
            if (segment != null) {
                segment.Appearance = Appearance.Button;
                segment.FlatStyle = FlatStyle.Flat;
                segment.TextAlign = ContentAlignment.MiddleCenter;
                segment.Padding = new Padding(10, 5, 10, 5);
                segment.UseVisualStyleBackColor = false;
                segment.BackColor = highContrast
                    ? (segment.Checked ? SystemColors.Highlight : SystemColors.Control)
                    : (segment.Checked ? Color.FromArgb(218, 232, 249) : parent.BackColor);
                segment.ForeColor = highContrast
                    ? (segment.Checked ? SystemColors.HighlightText : SystemColors.ControlText)
                    : (segment.Checked ? Color.FromArgb(0, 70, 157) : Color.FromArgb(30, 41, 59));
                segment.FlatAppearance.BorderColor = SystemColors.WindowText;
                segment.FlatAppearance.BorderSize = highContrast ? 1 : 0;
                segment.FlatAppearance.MouseOverBackColor = highContrast
                    ? segment.BackColor : Color.FromArgb(227, 236, 247);
                segment.FlatAppearance.CheckedBackColor = highContrast ? SystemColors.Highlight : Color.FromArgb(218, 232, 249);
                segment.AccessibleName = segment.Text;
            }
            ApplyControlPalette(control, highContrast);
        }
    }

    protected override void OnSystemColorsChanged(EventArgs e)
    {
        base.OnSystemColorsChanged(e);
        ApplyPalette(SystemInformation.HighContrast);
    }

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MultiChatWindow());
    }

    private MultiChatWindow()
    {
        Text = T("Multi-chat status", "多聊天状态");
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        FormBorderStyle = FormBorderStyle.Sizable;
        ClientSize = new Size(900, 680);
        MinimumSize = new Size(600, 420);
        TopMost = true;
        try { Font = new Font(English ? "Segoe UI" : "Microsoft YaHei UI", 9F); }
        catch { Font = SystemFonts.MessageBoxFont; }

        FlowLayoutPanel header = new FlowLayoutPanel();
        header.Dock = DockStyle.Top;
        header.TabIndex = 0;
        header.AutoSize = true;
        header.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        header.MinimumSize = new Size(0, 72);
        header.WrapContents = true;
        header.Padding = new Padding(12, 10, 12, 10);
        RadioButton tabMode = new RadioButton();
        tabMode.Text = T("Tab view", "标签视图");
        tabMode.AutoSize = true;
        tileMode.Text = T("Tiled view", "并排视图");
        tileMode.AutoSize = true;
        tileMode.Checked = true;
        CheckBox top = new CheckBox();
        top.Text = T("Always on top", "置顶");
        top.AutoSize = true;
        top.Margin = new Padding(12, 10, 3, 3);
        top.Checked = true;
        top.CheckedChanged += delegate { TopMost = top.Checked; };
        Label badge = new Label();
        badge.Text = T("Local Hook metadata self-report / not proof of identity or permission",
            "本机 Hook 元数据自报 / 不作为身份认证或权限依据");
        badge.Name = "toolbarEvidence";
        badge.AutoSize = true;
        header.SetFlowBreak(top, true);
        badge.MaximumSize = new Size(540, 0);
        badge.Margin = new Padding(12, 4, 4, 4);
        capacity.AutoSize = true;
        capacity.Font = new Font(Font, FontStyle.Bold);
        capacity.Margin = new Padding(12, 4, 4, 4);
        header.SizeChanged += delegate {
            if (WindowState == FormWindowState.Minimized) return;
            badge.MaximumSize = new Size(Math.Max(1,
                header.ClientSize.Width - header.Padding.Horizontal - badge.Margin.Horizontal), 0);
            capacity.MaximumSize = new Size(Math.Max(1,
                header.ClientSize.Width - header.Padding.Horizontal - capacity.Margin.Horizontal), 0);
        };
        Label masthead = new Label();
        masthead.Name = "toolbarTitle";
        masthead.Text = T("Multi-chat status", "多聊天状态");
        masthead.Font = new Font(Font.FontFamily, 13F, FontStyle.Bold);
        masthead.AutoSize = true;
        masthead.Margin = new Padding(4, 9, 16, 0);
        header.Controls.AddRange(new Control[] { masthead, tabMode, tileMode, top, badge, capacity });

        Panel content = new Panel();
        content.Name = "canvas";
        content.Dock = DockStyle.Fill;
        content.TabIndex = 1;
        ConfigureSessionBrowser();
        Panel headerRule = new Panel();
        headerRule.Name = "rule";
        headerRule.Dock = DockStyle.Top;
        headerRule.Height = 1;
        tiles.Dock = DockStyle.Fill;
        tiles.AutoScroll = true;
        tiles.Padding = new Padding(4);
        tiles.WrapContents = true;
        tiles.Visible = false;
        bool sizingTiles = false;
        tiles.Layout += delegate {
            if (sizingTiles || tiles.Controls.Count == 0 ||
                tiles.ClientSize.Width <= 0 || tiles.ClientSize.Height <= 0) return;
            sizingTiles = true;
            Point scroll = tiles.AutoScrollPosition;
            tiles.SuspendLayout();
            try
            {
                Control first = tiles.Controls[0];
                int minWidth = (int)Math.Ceiling(260 * BrowserScale);

                int scrollbar = tiles.VerticalScroll.Visible ? 0 : SystemInformation.VerticalScrollBarWidth;
                int width = Math.Max(0, tiles.ClientSize.Width - tiles.Padding.Horizontal - scrollbar);
                int columns = width >= 2 * (minWidth + first.Margin.Horizontal) ? 2 : 1;
                int tileWidth = Math.Max(minWidth, width / columns - first.Margin.Horizontal);

                foreach (Control tile in tiles.Controls)
                {
                    if (tile.Width != tileWidth) tile.Width = tileWidth;
                }
            }
            finally
            {
                tiles.ResumeLayout(true);
                tiles.AutoScrollPosition = new Point(-scroll.X, -scroll.Y);
                sizingTiles = false;
            }
        };
        empty.Dock = DockStyle.Fill;
        empty.TextAlign = ContentAlignment.MiddleCenter;
        empty.Text = T("Waiting for chat events\r\nConfirm that Codex Hooks are loaded and approved",
            "等待聊天事件\r\n请确认 Codex Hooks 已加载并通过审核");
        content.Controls.Add(sessionBrowser);
        content.Controls.Add(tiles);
        content.Controls.Add(empty);
        Controls.Add(content);
        Controls.Add(headerRule);
        Controls.Add(header);
        ApplyPalette(SystemInformation.HighContrast);

        tabMode.CheckedChanged += delegate {
            if (!tabMode.Checked) return;
            ApplyPalette(SystemInformation.HighContrast);
            UpdateViewMode();
        };
        tileMode.CheckedChanged += delegate {
            if (!tileMode.Checked) return;
            ApplyPalette(SystemInformation.HighContrast);
            UpdateViewMode();
        };
        Shown += delegate {
            Signal("ATC_WINDOW_SHOWN_V1");
            Thread reader = new Thread(ReadInput);
            reader.IsBackground = true;
            reader.Start();
        };
        FormClosed += delegate {
            // Preserve real UI intent if EOF races with closing; canceled closes clear it above.
            if (userCloseAction) Signal("ATC_WINDOW_USER_CLOSED_V1");
            lock (gate) { closing = true; latest = null; }
        };
    }

    private float BrowserScale { get { return sidebarHeading.Padding.Left / 16F; } }

    private void ConfigureSessionBrowser()
    {
        sessionBrowser.Dock = DockStyle.Fill;
        sessionBrowser.Visible = false;
        sidebar.Dock = DockStyle.Left;
        sidebar.TabIndex = 0;
        sidebarHeading.Text = T("Chats", "会话列表");
        sidebarHeading.Font = new Font(Font, FontStyle.Bold);
        sidebarHeading.Dock = DockStyle.Top;
        sidebarHeading.Padding = new Padding(16, 0, 0, 0);
        sidebarHeading.TextAlign = ContentAlignment.MiddleLeft;

        sessionList.AccessibleName = sidebarHeading.Text;
        sessionList.Dock = DockStyle.Fill;
        sessionList.BorderStyle = BorderStyle.None;
        sessionList.IntegralHeight = false;
        sessionList.DrawMode = DrawMode.OwnerDrawFixed;
        sessionList.DrawItem += DrawSession;
        sessionList.SelectedIndexChanged += delegate { SelectSession(sessionList.SelectedIndex); };

        sessionSelector.AccessibleName = sidebarHeading.Text;
        sessionSelector.Dock = DockStyle.Top;
        sessionSelector.TabIndex = 0;
        sessionSelector.DropDownStyle = ComboBoxStyle.DropDownList;
        sessionSelector.SelectedIndexChanged += delegate { SelectSession(sessionSelector.SelectedIndex); };

        Panel divider = new Panel();
        divider.Name = "sidebarDivider";
        divider.Dock = DockStyle.Right;
        divider.Width = 1;
        sidebar.Controls.Add(sessionList);
        sidebar.Controls.Add(sidebarHeading);
        sidebar.Controls.Add(divider);
        activeDetail.Dock = DockStyle.Fill;
        activeDetail.TabIndex = 1;
        sessionBrowser.Controls.Add(activeDetail);
        sessionBrowser.Controls.Add(sidebar);
        sessionBrowser.Controls.Add(sessionSelector);
        sessionBrowser.SizeChanged += delegate { LayoutSessionBrowser(); };
        LayoutSessionBrowser();
    }

    private void LayoutSessionBrowser()
    {
        bool wide = sessionBrowser.Width >= 780 * BrowserScale;
        if (sessionBrowser.Width <= 0 || WindowState == FormWindowState.Minimized) return;
        bool moveFocus = wide ? sessionSelector.Focused : sessionList.Focused;
        sidebar.Width = Math.Min((int)(290 * BrowserScale), sessionBrowser.Width / 3);
        sidebarHeading.Height = Math.Max(sidebarHeading.Font.Height + 8, (int)(44 * BrowserScale));
        sessionList.ItemHeight = Math.Max(sessionList.Font.Height * 2 + 8, (int)(54 * BrowserScale));
        Control shown = wide ? sidebar : (Control)sessionSelector;
        Control hidden = wide ? (Control)sessionSelector : sidebar;
        shown.Show();
        if (moveFocus) (wide ? (Control)sessionList : sessionSelector).Focus();
        hidden.Hide();
    }

    private void DrawSession(object sender, DrawItemEventArgs e)
    {
        if (e.Index < 0 || e.Index >= sessionList.Items.Count) return;
        bool selected = (e.State & DrawItemState.Selected) != 0;
        Color blue = Color.FromArgb(0, 78, 181);
        Color fill = selected
            ? (highContrastPalette ? SystemColors.Highlight : Color.FromArgb(218, 232, 249))
            : sessionList.BackColor;
        Color text = highContrastPalette && selected ? SystemColors.HighlightText : sessionList.ForeColor;
        using (SolidBrush brush = new SolidBrush(fill))
            e.Graphics.FillRectangle(brush, e.Bounds);
        if (!highContrastPalette)
        {
            using (SolidBrush brush = new SolidBrush(selected ? blue : Color.FromArgb(222, 226, 232)))
            {
                if (selected)
                    e.Graphics.FillRectangle(brush, e.Bounds.X, e.Bounds.Y,
                        Math.Max(2, (int)(4 * BrowserScale)), e.Bounds.Height);
                else
                    e.Graphics.FillRectangle(brush, e.Bounds.X + sidebarHeading.Padding.Left,
                        e.Bounds.Bottom - 1, Math.Max(0, e.Bounds.Width - sidebarHeading.Padding.Left), 1);
            }
        }
        string title = (string)sessionList.Items[e.Index];
        Panel page = (Panel)activeDetail.Controls[e.Index];
        string project = page.AccessibleName;
        string metadata = title.Length > project.Length + 3 ? title.Substring(project.Length + 3) : "";
        int inset = sidebarHeading.Padding.Left;
        int lineHeight = sessionList.Font.Height + 2;
        Rectangle line = new Rectangle(e.Bounds.X + inset, e.Bounds.Y + (e.Bounds.Height - 2 * lineHeight) / 2,
            Math.Max(0, e.Bounds.Width - 2 * inset), lineHeight);
        TextFormatFlags flags = TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix;
        TextRenderer.DrawText(e.Graphics, project, sidebarHeading.Font, line, text, flags);
        line.Offset(0, lineHeight);
        TextRenderer.DrawText(e.Graphics, metadata, sessionList.Font, line,
            highContrastPalette ? text : (selected ? Color.FromArgb(0, 70, 157) : Color.FromArgb(71, 85, 105)), flags);
        e.DrawFocusRectangle();
    }

    private void SelectSession(int index)
    {
        if (syncingSelection) return;
        syncingSelection = true;
        try
        {
            sessionList.SelectedIndex = index;
            sessionSelector.SelectedIndex = index;
            Panel next = index < 0 ? null : (Panel)activeDetail.Controls[index];
            if (next == selectedDetail) return;
            if (selectedDetail != null) selectedDetail.Hide();
            selectedDetail = next;
            if (selectedDetail != null) selectedDetail.Show();
        }
        finally { syncingSelection = false; }
    }

    private void UpdateViewMode()
    {
        Control next = tileMode.Checked ? (Control)tiles : sessionBrowser;
        Control previous = tileMode.Checked ? (Control)sessionBrowser : tiles;
        previous.Visible = false;
        bool hasSessions = views.Count != 0;
        empty.Visible = !hasSessions;
        if (!hasSessions)
        {
            next.Visible = false;
            return;
        }
        if (!next.Visible)
        {
            next.Parent.PerformLayout();
            next.Bounds = next.Parent.DisplayRectangle;
            next.Visible = true;
            next.PerformLayout();
            if (next == sessionBrowser) LayoutSessionBrowser();
        }
    }

    private static Label MakeHeading()
    {
        Label heading = new Label();
        heading.Dock = DockStyle.Top;
        heading.AutoEllipsis = false;
        heading.Font = new Font(English ? "Segoe UI" : "Microsoft YaHei UI", 13F, FontStyle.Bold);
        heading.UseMnemonic = false;
        heading.TextAlign = ContentAlignment.TopLeft;
        return heading;
    }

    private static TextBox MakeSummary()
    {
        TextBox summary = MakeTextBox();
        summary.Dock = DockStyle.Top;
        summary.Height = 0;
        summary.WordWrap = true;
        summary.ScrollBars = ScrollBars.None;
        summary.BorderStyle = BorderStyle.None;
        return summary;
    }

    private static TextBox MakeTextBox()
    {
        TextBox text = new TextBox();
        text.Dock = DockStyle.Fill;
        text.BorderStyle = BorderStyle.None;
        text.Multiline = true;
        text.ReadOnly = true;
        text.ScrollBars = ScrollBars.Both;
        text.WordWrap = false;
        return text;
    }

    private static Dictionary<string, object> Map(object value)
    {
        return value as Dictionary<string, object>;
    }

    private static object Get(Dictionary<string, object> data, string key)
    {
        object value;
        return data != null && data.TryGetValue(key, out value) ? value : null;
    }

    private static bool Keys(Dictionary<string, object> data, params string[] keys)
    {
        if (data == null || data.Count != keys.Length) return false;
        foreach (string key in keys)
            if (!data.ContainsKey(key)) return false;
        return true;
    }

    private static bool Integer(object value, out long result)
    {
        result = 0;
        decimal number;
        if (value is int) number = (int)value;
        else if (value is long) number = (long)value;
        else if (value is decimal) number = (decimal)value;
        else return false;
        if (number < 0 || number > MaxSafeInteger || decimal.Truncate(number) != number)
            return false;
        result = (long)number;
        return true;
    }

    private static bool Date(object value)
    {
        string text = value as string;
        if (text == null || !Utc.IsMatch(text)) return false;
        DateTime parsed;
        return DateTime.TryParseExact(text,
            new string[] {
                "yyyy-MM-dd'T'HH:mm:ss'Z'",
                "yyyy-MM-dd'T'HH:mm:ss.f'Z'",
                "yyyy-MM-dd'T'HH:mm:ss.ff'Z'",
                "yyyy-MM-dd'T'HH:mm:ss.fff'Z'"
            },
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out parsed);
    }

    private static bool Match(object value, Regex pattern)
    {
        string text = value as string;
        return text != null && pattern.IsMatch(text);
    }

    private static bool NullableMatch(object value, Regex pattern)
    {
        return value == null || Match(value, pattern);
    }

    private static bool ValidHistory(object value)
    {
        object[] history = value as object[];
        if (history == null || history.Length > 20) return false;
        foreach (object entry in history)
        {
            Dictionary<string, object> item = Map(entry);
            if (!Keys(item, "event", "at", "toolName", "toolUseId") ||
                !(Get(item, "event") is string) ||
                !LifecycleEvents.Contains((string)Get(item, "event")) ||
                !Date(Get(item, "at")) ||
                !NullableMatch(Get(item, "toolName"), Tool) ||
                !NullableMatch(Get(item, "toolUseId"), ToolId)) return false;
        }
        return true;
    }

    private static bool ValidSession(object value)
    {
        Dictionary<string, object> session = Map(value);
        if (!Keys(session, "sessionId", "project", "status", "turnId", "source",
            "lastSeen", "toolName", "toolUseId", "history")) return false;
        string project = Get(session, "project") as string;
        string status = Get(session, "status") as string;
        return Match(Get(session, "sessionId"), Uuid) &&
            project != null && Project.IsMatch(project) && project != "." && project != ".." &&
            status != null && Statuses.Contains(status) &&
            NullableMatch(Get(session, "turnId"), Uuid) &&
            (Get(session, "source") as string) == "hook" &&
            Date(Get(session, "lastSeen")) &&
            NullableMatch(Get(session, "toolName"), Tool) &&
            NullableMatch(Get(session, "toolUseId"), ToolId) &&
            ValidHistory(Get(session, "history"));
    }


    private static bool ValidBridge(object value, bool multi)
    {
        Dictionary<string, object> bridge = Map(value);
        string[] keys = multi
            ? new string[] { "threadId", "instanceCount", "state", "lastConfirmedAt", "referenceState", "lastReferenceAt" }
            : new string[] { "state", "lastConfirmedAt", "referenceState", "lastReferenceAt" };
        if (bridge == null || bridge.Count != keys.Length) return false;
        foreach (string key in keys) if (!bridge.ContainsKey(key)) return false;
        string state = Get(bridge, "state") as string;
        string reference = Get(bridge, "referenceState") as string;
        if (state != "responsive" && state != "unverified" && state != "ended" &&
            state != "unknown" && state != "multiple") return false;
        if (reference != "verified" && reference != "unverified") return false;
        foreach (string key in new string[] { "lastConfirmedAt", "lastReferenceAt" })
            if (Get(bridge, key) != null && !BridgeDate(Get(bridge, key))) return false;
        if (multi)
        {
            object count = Get(bridge, "instanceCount");
            if (!(count is int) || (int)count < 0 || (int)count > 16) return false;
            string id = Get(bridge, "threadId") as string;
            if (id == null || !System.Text.RegularExpressions.Regex.IsMatch(id,
                @"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z")) return false;
        }
        return true;
    }

    private static bool BridgeDate(object value)
    {
        string text = value as string;
        DateTime parsed;
        return text != null && text.Length <= 24 && DateTime.TryParseExact(text,
            new string[] { "yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.f'Z'",
                "yyyy-MM-dd'T'HH:mm:ss.ff'Z'", "yyyy-MM-dd'T'HH:mm:ss.fff'Z'" },
            CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
            out parsed);
    }

    private static string BridgeText(Dictionary<string, object> bridge)
    {
        string state = Get(bridge, "state") as string;
        string communication = T("No record / pending verification", "无记录 / 待核验");
        switch (state)
        {
            case "responsive": communication = T("Recent response", "最近响应"); break;
            case "unverified": communication = T("Pending verification", "待核验"); break;
            case "ended": communication = T("Ended", "已结束"); break;
            case "unknown": communication = T("Unknown", "未知"); break;
            case "multiple": communication = T("Multiple instances / pending verification", "多个实例 / 待核验"); break;
        }
        return T("Assistant communication: ", "助手通信：") + communication +
            T(" · Last confirmed: ", " · 最近确认：") + (Get(bridge, "lastConfirmedAt") as string ?? T("No record", "无记录")) +
            "\r\n" + T("Current Agent reference: ", "当前 Agent 引用：") +
            ((Get(bridge, "referenceState") as string) == "verified" ? T("Verified", "已核验") : T("Pending verification", "待核验")) +
            T(" · Last reference verification: ", " · 最近引用核验：") + (Get(bridge, "lastReferenceAt") as string ?? T("No record", "无记录")) +
            "\r\n" + T("Local self-reported evidence / not proof of identity or permission", "本机自报证据 / 不作为身份认证或权限依据");
    }

    internal static Dictionary<string, object> ParseSnapshot(string line)
    {
        try
        {
            if (line == null || line.Length > FrameLimit ||
                Utf8.GetByteCount(line) + 1 > FrameLimit) return null;
            JavaScriptSerializer parser = new JavaScriptSerializer();
            parser.MaxJsonLength = FrameLimit;
            parser.RecursionLimit = 24;
            Dictionary<string, object> snapshot = Map(parser.DeserializeObject(line));
            bool v2 = snapshot != null && snapshot.ContainsKey("bridges");
            bool hasBridgeCapacity = snapshot != null && snapshot.ContainsKey("bridgeCapacityFull");
            if (hasBridgeCapacity && (!v2 || !(Get(snapshot, "bridgeCapacityFull") is bool))) return null;
            if (!(v2 ? (hasBridgeCapacity ? Keys(snapshot, "kind", "version", "generatedAt", "displayRequest", "sessions", "capacity", "bridges", "bridgeCapacityFull") : Keys(snapshot, "kind", "version", "generatedAt", "displayRequest", "sessions", "capacity", "bridges"))
                : Keys(snapshot, "kind", "version", "generatedAt", "displayRequest", "sessions", "capacity"))) return null;
            long version;
            long displayRequest;
            if ((Get(snapshot, "kind") as string) != "multi_chat" ||
                !Integer(Get(snapshot, "version"), out version) || version != (v2 ? 2 : 1) ||
                !Date(Get(snapshot, "generatedAt")) ||
                !Integer(Get(snapshot, "displayRequest"), out displayRequest)) return null;
            object[] sessions = Get(snapshot, "sessions") as object[];
            if (sessions == null || sessions.Length > 16) return null;
            HashSet<string> ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (object entry in sessions)
            {
                if (!ValidSession(entry) ||
                    !ids.Add((string)Get(Map(entry), "sessionId"))) return null;
            }
            Dictionary<string, object> capacity = Map(Get(snapshot, "capacity"));
            long maxSessions;
            if (!Keys(capacity, "maxSessions", "full") ||
                !Integer(Get(capacity, "maxSessions"), out maxSessions) || maxSessions != 16 ||
                !(Get(capacity, "full") is bool)) return null;
            if (v2)
            {
                object[] bridges = Get(snapshot, "bridges") as object[];
                if (bridges == null || bridges.Length > 16) return null;
                HashSet<string> bridgeIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (object bridge in bridges)
                    if (!ValidBridge(bridge, true) || !bridgeIds.Add((string)Get(Map(bridge), "threadId"))) return null;
            }
            return snapshot;
        }
        catch { return null; }
    }

    private void ReadInput()
    {
        try
        {
            using (Stream input = Console.OpenStandardInput())
            {
                byte[] buffer = new byte[8192];
                byte[] line = new byte[FrameLimit - 1];
                int length = 0;
                bool oversized = false;
                int count;
                while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    for (int i = 0; i < count; i++)
                    {
                        byte current = buffer[i];
                        if (current == 10)
                        {
                            if (!oversized)
                            {
                                try
                                {
                                    Dictionary<string, object> snapshot =
                                        ParseSnapshot(Utf8.GetString(line, 0, length));
                                    if (snapshot != null) QueueSnapshot(snapshot);
                                }
                                catch { }
                            }
                            length = 0;
                            oversized = false;
                        }
                        else if (!oversized)
                        {
                            if (length < line.Length) line[length++] = current;
                            else { oversized = true; length = 0; }
                        }
                    }
                }
            }
        }
        catch { }
        try { if (!IsDisposed) BeginInvoke(new Action(Close)); }
        catch { }
    }

    private void QueueSnapshot(Dictionary<string, object> snapshot)
    {
        lock (gate)
        {
            if (closing) return;
            long request;
            Integer(Get(snapshot, "displayRequest"), out request);
            if (request > lastDisplayRequest) activatePending = true;
            if (request > lastDisplayRequest) lastDisplayRequest = request;
            latest = snapshot;
            if (scheduled) return;
            scheduled = true;
        }
        try { BeginInvoke(new Action(ApplyLatest)); }
        catch { lock (gate) { scheduled = false; latest = null; } }
    }

    private void ApplyLatest()
    {
        Dictionary<string, object> snapshot;
        bool activate;
        lock (gate)
        {
            if (closing) return;
            snapshot = latest;
            latest = null;
            activate = activatePending;
            activatePending = false;
            scheduled = false;
        }
        if (snapshot == null) return;
        List<object> sessions = new List<object>((object[])Get(snapshot, "sessions"));
        Dictionary<string, Dictionary<string, object>> bridges = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        object[] bridgeEntries = Get(snapshot, "bridges") as object[];
        if (bridgeEntries != null) foreach (object entry in bridgeEntries)
        {
            Dictionary<string, object> bridge = Map(entry);
            string id = (string)Get(bridge, "threadId");
            bridges.Add(id, bridge);
            bool found = false;
            foreach (object item in sessions) if (String.Equals((string)Get(Map(item), "sessionId"), id, StringComparison.OrdinalIgnoreCase)) found = true;
            if (!found) sessions.Add(new Dictionary<string, object> { { "sessionId", id } });
        }
        HashSet<string> present = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (object entry in sessions)
            present.Add((string)Get(Map(entry), "sessionId"));

        Point tileScroll = tiles.AutoScrollPosition;
        int listTop = sessionList.Items.Count == 0 ? 0 : sessionList.TopIndex;
        bool selectorsChanged = false;
        syncingSelection = true;
        sessionList.BeginUpdate();
        sessionSelector.BeginUpdate();
        try
        {
            List<string> removed = new List<string>();
            foreach (KeyValuePair<string, SessionView> pair in views)
            {
                if (!present.Contains(pair.Key))
                {
                    int index = activeDetail.Controls.GetChildIndex(pair.Value.Detail);
                    sessionList.Items.RemoveAt(index);
                    sessionSelector.Items.RemoveAt(index);
                    activeDetail.Controls.Remove(pair.Value.Detail);
                    if (selectedDetail == pair.Value.Detail) selectedDetail = null;
                    selectorsChanged = true;
                    tiles.Controls.Remove(pair.Value.Tile);
                    pair.Value.Detail.Dispose();
                    pair.Value.Tile.Dispose();
                    removed.Add(pair.Key);
                }
            }
            foreach (string id in removed) views.Remove(id);

            foreach (object entry in sessions)
            {
                Dictionary<string, object> session = Map(entry);
                string id = (string)Get(session, "sessionId");
                string project = Get(session, "project") as string ?? T("Project unknown", "项目未知");
                string hookState = session.ContainsKey("source") ? Status((string)Get(session, "status")) :
                    T("No Hook record", "无 Hook 记录");
                string title = project + " · " + id.Substring(24, 12) + " · " + hookState;
                SessionView view;
                if (!views.TryGetValue(id, out view))
                {
                    view = new SessionView();
                    view.Detail.Tag = id;
                    views.Add(id, view);
                    view.Detail.Dock = DockStyle.Fill;
                    view.Detail.Visible = false;
                    activeDetail.Controls.Add(view.Detail);
                    sessionList.Items.Add(title);
                    sessionSelector.Items.Add(title);
                    selectorsChanged = true;
                    tiles.Controls.Add(view.Tile);
                }
                view.Detail.AccessibleName = project;
                view.Detail.Text = title;
                int index = activeDetail.Controls.GetChildIndex(view.Detail);
                if ((string)sessionList.Items[index] != title)
                {
                    sessionList.Items[index] = title;
                    sessionSelector.Items[index] = title;
                    selectorsChanged = true;
                }
                view.DetailHeading.Text = project;
                view.TileHeading.Text = project;
                ApplyControlPalette(view.Detail, highContrastPalette);
                ApplyControlPalette(view.Tile, highContrastPalette);
                view.Detail.BackColor = SurfaceColor(highContrastPalette);
                view.Tile.BackColor = SurfaceColor(highContrastPalette);
                Dictionary<string, object> bridge;
                bridges.TryGetValue(id, out bridge);
                string summary = BridgeText(bridge).Split(new string[] { " · " }, StringSplitOptions.None)[0] +
                    "\r\n" + T("Current Agent reference: ", "当前 Agent 引用：") +
                    ((Get(bridge, "referenceState") as string) == "verified" ? T("Verified", "已核验") : T("Pending verification", "待核验"));
                string tool = Get(session, "toolName") as string;
                foreach (Control container in new Control[] { view.Detail, view.Tile })
                {
                    Label badge = (Label)container.Controls["hookBadge"];
                    badge.Text = T("Hook · ", "Hook · ") + hookState;
                    TextBox overview = (TextBox)container.Controls["toolOverview"];
                    container.Controls["sessionIdentity"].Text = id.Substring(24, 12);
                    overview.AccessibleName = T("Latest tool: ", "最近工具：") + title;
                    SetText(overview, tool ?? "");
                }
                foreach (TextBox box in new TextBox[] { view.DetailText, view.TileText })
                    box.AccessibleName = T("Details: ", "详情：") + title + " · " + id;
                foreach (TextBox box in new TextBox[] { view.DetailSummary, view.TileSummary })
                {
                    box.AccessibleName = T("Summary: ", "摘要：") + title + " · " + id;
                    SetText(box, summary);
                }
                view.DetailHeading.AccessibleName = view.TileHeading.AccessibleName = title + " · " + id;
                view.DetailToggle.AccessibleName = view.DetailToggle.Text + " · " + title + " · " + id;
                view.TileToggle.AccessibleName = view.TileToggle.Text + " · " + title + " · " + id;
                string details = BridgeText(bridge) + (bridge == null ? "" :
                    "\r\n" + T("Instance count: ", "实例数：") + Get(bridge, "instanceCount")) +
                    "\r\n\r\n" + Details(session);
                SetText(view.DetailText, details);
                SetText(view.TileText, details);
            }
        }
        finally
        {
            sessionSelector.EndUpdate();
            sessionList.EndUpdate();
            syncingSelection = false;
        }
        int selectedIndex = selectedDetail == null ? (views.Count == 0 ? -1 : 0) :
            activeDetail.Controls.GetChildIndex(selectedDetail);
        SelectSession(selectedIndex);
        if (selectorsChanged && selectedIndex >= 0)
            sessionList.TopIndex = Math.Min(listTop, sessionList.Items.Count - 1);
        if (tiles.AutoScrollPosition.X != tileScroll.X ||
            tiles.AutoScrollPosition.Y != tileScroll.Y)
            tiles.AutoScrollPosition = new Point(-tileScroll.X, -tileScroll.Y);

        UpdateViewMode();
        Dictionary<string, object> cap = Map(Get(snapshot, "capacity"));
        capacity.Text = (bool)Get(cap, "full")
            ? T("Session capacity reached (16)", "会话容量已满（16）") : "";
        if (Object.Equals(Get(snapshot, "bridgeCapacityFull"), true))
            capacity.Text += (capacity.Text.Length > 0 ? "\r\n" : "") +
                T("Connection status capacity reached; some chats may be missing", "连接状态容量不足，部分聊天可能未显示");
        if (activate)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }
    }

    private static void SetText(TextBox control, string text)
    {
        PreserveText(control, text);
    }

    private static string Status(string status)
    {
        switch (status)
        {
            case "connected": return T("Connected", "已连接");
            case "running": return T("Running", "运行中");
            case "tool_running": return T("Tool call in progress", "工具调用中");
            case "waiting": return T("Waiting for approval", "等待审批");
            case "idle": return T("Idle", "空闲");
            case "interrupted": return T("Interrupted", "已中断");
            case "ended": return T("Ended", "已结束");
            default: return T("Unknown", "状态未知");
        }
    }

    private static string Value(Dictionary<string, object> data, string key)
    {
        return Get(data, key) as string ?? T("Unknown", "未知");
    }

    private static string Details(Dictionary<string, object> session)
    {
        string id = (string)Get(session, "sessionId");
        StringBuilder text = new StringBuilder();
        text.AppendLine(T("Task: Unknown (not supplied by Hook)", "任务：未知（Hook 未提供）"));
        text.AppendLine(T("Actual adoption: Unknown (no Agent report)", "实际采用：未知（无 Agent 自报）"));
        if (!session.ContainsKey("source"))
        {
            text.AppendLine(T("Chat events: No Hook record", "聊天事件：无 Hook 记录"));
            text.AppendLine(T("Session: ", "会话：") + id);
            return text.ToString();
        }
        text.AppendLine(T("Project: ", "项目：") + Value(session, "project"));
        text.AppendLine(T("Session: ", "会话：") + id.Substring(0, 8) +
            T(" · Full ID: ", " · 完整 ID：") + id);
        text.AppendLine(T("Chat events (Hook): ", "聊天事件（Hook）：") + Status((string)Get(session, "status")));
        text.AppendLine(T("Last received: ", "最近接收：") + Value(session, "lastSeen"));
        text.AppendLine(T("Latest tool: ", "最近工具：") + Value(session, "toolName"));
        text.AppendLine(T("Tool call ID: ", "工具调用 ID：") + Value(session, "toolUseId"));
        text.AppendLine(T("Turn ID: ", "轮次 ID：") + Value(session, "turnId"));
        text.AppendLine(T("Event history:", "事件记录："));
        foreach (object entry in (object[])Get(session, "history"))
        {
            Dictionary<string, object> item = Map(entry);
            string name = Value(item, "event");
            text.AppendLine(Value(item, "at") + " · " + name +
                (name == "PostToolUse"
                    ? T(" (Returned, does not mean success)", "（已返回，不代表成功）") : ""));
            text.AppendLine(T("  Tool: ", "  工具：") + Value(item, "toolName") +
                T(" · Call ID: ", " · 调用 ID：") + Value(item, "toolUseId"));
        }
        return text.ToString();
    }
}
