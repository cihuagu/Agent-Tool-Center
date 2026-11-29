using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class AgentStatusWindow : Form
{
    private static readonly bool English =
        Environment.GetEnvironmentVariable("ATC_UI_LANGUAGE") == "en";

    private static string T(string en, string zh)
    {
        return English ? en : zh;
    }

    private readonly Panel callCard = new CallCard();
    private readonly Button copyId = new ActionButton(false, true);
    // Injectable in owned native probes; production writes only on an explicit click.
    private Action<string> clipboardWriter = delegate(string value) { Clipboard.SetText(value); };
    private string displayedCallId = "";
    private DateTime copyFeedbackUntil;
    private readonly Label callTime = new Label();
    private readonly Panel timeline = new TimelinePanel();
    private readonly Label timelineHeading = new Label();
    private readonly Label timelineEmpty = new Label();
    private readonly Button details = new ActionButton(false);
    private readonly Label communicationCaption = new Label();
    private readonly Label referenceCaption = new Label();
    private readonly List<TimelineEntry> timelineEntries = new List<TimelineEntry>();
    private int timelineWidth;
    private bool useHighContrast;
    private static readonly Color DesktopInk = Color.FromArgb(35, 51, 70);
    private static readonly Color SecondaryInk = Color.FromArgb(73, 91, 111);
    private static readonly Color Fog = Color.FromArgb(242, 247, 252);
    private static readonly Color Azure = Color.FromArgb(47, 93, 144);
    private static readonly Color FogBorder = Color.FromArgb(210, 223, 237);
    private bool detailsOpen;
    private const int BaselineDpi = 96;
    private static readonly string[] UtcFormats = {
        "yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFF'Z'"
    };
    private int dpi = BaselineDpi;
    private Font bodyFont, titleFont, toolFont, monoFont, boldFont;
    private bool initialized;
    private readonly Label chatHeading = new Label();
    private readonly Label callState = new CallBadge();
    private readonly Panel callRule = new Panel();
    private readonly Panel factRule = new Panel();
    private readonly Label reference = new Label();
    private readonly Label confirmation = new Label();

    private readonly Label identity = new Label();
    private readonly Label hookStatus = new Label();
    private readonly Panel footerRule = new Panel();
    private readonly CheckBox top = new CheckBox();
    private readonly Label connection = new Label();
    private readonly Label task = new Label();
    private readonly Label capabilities = new Label();
    private readonly Label status = new Label();
    private readonly Label elapsed = new Label();
    private readonly Label observer = new Label();
    private readonly TextBox history = new TextBox();
    private readonly Button expand = new ActionButton(false);
    private readonly CheckBox hideEnded = new CheckBox();
    private readonly Button closeWindow = new ActionButton(true);
    private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    private readonly object gate = new object();
    private Dictionary<string, object> latest;
    private Dictionary<string, object> displayedSnapshot;
    private Dictionary<string, object> current;
    private Dictionary<string, object> hostCurrent;
    private bool desktopMode;
    private bool scheduled;
    private bool closing;
    private bool expanded;
    private bool summaryHidden;
    private bool userCloseAction;

    private static void Signal(string marker)
    {
        try { Console.Out.WriteLine(marker); Console.Out.Flush(); } catch { /* fixed markers only */ }
    }

    protected override void WndProc(ref Message message)
    {
        // Title X and Alt+F4 arrive as SC_CLOSE; Form.Close alone is not a UI action.
        if (message.Msg == 0x112 && (message.WParam.ToInt64() & 0xFFF0) == 0xF060)
            userCloseAction = true;
        if (message.Msg == 0x02E0 && initialized)
        {
            // WinForms automatic scaling is disabled. Adopt the new monitor's
            // pixel origin and recompute every size from the 96 DPI baseline.
            NativeRectangle suggested = (NativeRectangle)Marshal.PtrToStructure(
                message.LParam, typeof(NativeRectangle));
            Rectangle proposedBounds = Rectangle.FromLTRB(suggested.Left, suggested.Top, suggested.Right, suggested.Bottom);
            dpiWorkingArea = Screen.FromRectangle(proposedBounds).WorkingArea;
            try
            {
                arrangingSummary = true;
                try { Location = proposedBounds.Location; }
                finally { arrangingSummary = false; }
                ApplyDpi((int)(message.WParam.ToInt64() & 0xffff));
            }
            finally { dpiWorkingArea = null; }
            message.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref message);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.Cancel) userCloseAction = false;
    }

    // Keep the palette testable without changing the user's system settings.
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern int GetScrollPos(IntPtr handle, int bar);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr handle, int message, IntPtr wparam, IntPtr lparam);

    private static void PreserveText(TextBox box, string text)
    {
        if (box.Text == text) return;
        if (!box.IsHandleCreated)
        {
            box.Text = text;
            return;
        }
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

    private static void RoundedBox(Graphics graphics, Rectangle bounds, int radius, Color fill, Color stroke)
    {
        if (bounds.Width < 3 || bounds.Height < 3) return;
        int diameter = Math.Min(2 * radius, Math.Min(bounds.Width, bounds.Height));
        using (GraphicsPath outline = new GraphicsPath())
        using (SolidBrush brush = new SolidBrush(fill))
        using (Pen pen = new Pen(stroke))
        {
            outline.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
            outline.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
            outline.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
            outline.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
            outline.CloseFigure();
            graphics.SmoothingMode = SmoothingMode.AntiAlias;
            graphics.FillPath(brush, outline);
            if (stroke != Color.Empty) graphics.DrawPath(pen, outline);
        }
    }

    private sealed class CallCard : Panel
    {
        internal bool HighContrast;

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            e.Graphics.Clear(Parent.BackColor);
            RoundedBox(e.Graphics, new Rectangle(0, 0, Width - 1, Height - 1),
                Math.Max(1, Font.Height * 3 / 4), BackColor,
                HighContrast ? SystemColors.WindowText : FogBorder);
        }
    }

    private sealed class TimelineEntry
    {
        internal DateTimeOffset? Time;
        internal string Action, Event, CallId, Tool;
    }

    private sealed class TimelinePanel : Panel
    {
        internal TimelinePanel() { SetStyle(ControlStyles.Selectable, true); }

        protected override bool ProcessCmdKey(ref Message message, Keys key)
        {
            int direction = key == Keys.Down ? 1 : key == Keys.Up ? -1 : 0;
            if (direction == 0) return base.ProcessCmdKey(ref message, key);
            AutoScrollPosition = new Point(0, Math.Max(0, -AutoScrollPosition.Y + direction * Font.Height));
            return true;
        }
    }

    private sealed class TimelineTrack : Control
    {
        internal bool First, Last, Running;

        protected override void OnPaint(PaintEventArgs e)
        {
            bool contrast = SystemInformation.HighContrast;
            Color accent = contrast ? SystemColors.WindowText : Azure;
            Color line = contrast ? accent : Color.FromArgb(191, 209, 228);
            int x = Width / 2;
            int y = Font.Height / 2 + 2;
            int radius = Math.Max(2, Font.Height / 5);
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (Pen pen = new Pen(line))
                e.Graphics.DrawLine(pen, x, First ? y : 0, x, Last ? y : Height);
            using (SolidBrush brush = new SolidBrush(Running ? BackColor : accent))
                e.Graphics.FillEllipse(brush, x - radius, y - radius, radius * 2, radius * 2);
            using (Pen pen = new Pen(accent))
                e.Graphics.DrawEllipse(pen, x - radius, y - radius, radius * 2, radius * 2);
        }
    }

    private sealed class CallBadge : Label
    {
        internal bool HighContrast, Running;
        protected override void OnPaint(PaintEventArgs e)
        {
            bool highContrast = HighContrast;
            RoundedBox(e.Graphics, new Rectangle(0, 1, Width - 1, Height - 3), Height / 3,
                highContrast ? SystemColors.Window : Running ? Color.FromArgb(224, 236, 249) : Color.White,
                highContrast ? SystemColors.WindowText : FogBorder);
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle,
                highContrast ? SystemColors.WindowText : Color.FromArgb(23, 73, 136),
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter |
                TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
        }
    }

    private sealed class ActionButton : Button
    {
        internal bool Primary;
        private readonly bool borderless;
        internal bool HighContrast;
        private bool hovered;
        private bool pressed;

        internal ActionButton(bool primary, bool borderless = false)
        {
            Primary = primary;
            this.borderless = borderless;
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            base.OnMouseEnter(e);
            hovered = true;
            Invalidate();
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            hovered = false;
            Invalidate();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            pressed = e.Button == MouseButtons.Left;
            Invalidate();
        }

        protected override void OnMouseCaptureChanged(EventArgs e)
        {
            base.OnMouseCaptureChanged(e);
            if (!Capture) pressed = false;
            Invalidate();
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            pressed = false;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            if (HighContrast) { base.OnPaint(e); return; }
            e.Graphics.Clear(Parent.BackColor);
            Color fill = pressed && hovered ? FlatAppearance.MouseDownBackColor :
                hovered ? FlatAppearance.MouseOverBackColor : BackColor;
            RoundedBox(e.Graphics, new Rectangle(0, 0, Width - 1, Height - 1), Height / 5,
                fill, Primary || borderless ? Color.Empty : FlatAppearance.BorderColor);
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, ForeColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
            if (Focused && ShowFocusCues)
            {
                Rectangle focus = ClientRectangle;
                focus.Inflate(-4, -4);
                ControlPaint.DrawFocusRectangle(e.Graphics, focus, ForeColor, fill);
            }
        }
    }

    private static Color SurfaceColor(bool highContrast)
    {
        return highContrast ? SystemColors.Window : Color.White;
    }

    private void ApplyPalette(bool highContrast)
    {
        useHighContrast = highContrast;
        BackColor = highContrast ? SystemColors.Control : Color.White;
        ForeColor = highContrast ? SystemColors.ControlText : Color.FromArgb(30, 41, 59);
        ApplyControlPalette(this, highContrast);
        ((CallCard)callCard).HighContrast = highContrast;
        ((ActionButton)details).HighContrast = highContrast;
        ((ActionButton)copyId).HighContrast = highContrast;
        ((CallBadge)callState).HighContrast = highContrast;
        ((ActionButton)expand).HighContrast = highContrast;
        ((ActionButton)closeWindow).HighContrast = highContrast;
        ((ActionButton)expand).Primary = desktopMode;
        ((ActionButton)closeWindow).Primary = !desktopMode;
        foreach (Panel rule in new Panel[] { callRule, factRule, footerRule })
            rule.BackColor = highContrast ? SystemColors.WindowText : Color.FromArgb(218, 224, 232);
        if (!highContrast)
        {
            Button primary = desktopMode ? expand : closeWindow;
            primary.BackColor = desktopMode ? Azure : Color.FromArgb(34, 99, 208);
            primary.ForeColor = Color.White;
            primary.FlatAppearance.BorderColor = primary.BackColor;
            primary.FlatAppearance.MouseOverBackColor = desktopMode ? Color.FromArgb(40, 80, 127) : Color.FromArgb(0, 63, 151);
            primary.FlatAppearance.MouseDownBackColor = desktopMode ? Color.FromArgb(32, 66, 108) : Color.FromArgb(0, 51, 124);
            callCard.BackColor = desktopMode ? Fog : Color.FromArgb(239, 246, 255);
            foreach (Control child in callCard.Controls) child.BackColor = callCard.BackColor;
            copyId.ForeColor = Color.FromArgb(42, 77, 115);
            timeline.BackColor = Color.FromArgb(248, 251, 254);
            timelineHeading.BackColor = BackColor;
            timelineEmpty.BackColor = timeline.BackColor;
            if (desktopMode)
            {
                task.ForeColor = DesktopInk;
                foreach (Label label in new Label[] { chatHeading, communicationCaption, referenceCaption, identity })
                    label.ForeColor = SecondaryInk;
                expand.Font = boldFont;
            }
            else expand.Font = bodyFont;
            foreach (Control row in timeline.Controls)
            {
                row.BackColor = timeline.BackColor;
                foreach (Control child in row.Controls)
                {
                    child.BackColor = timeline.BackColor;
                    if (child is Label && !child.Font.Bold) child.ForeColor = SecondaryInk;
                }
            }
            foreach (Label label in new Label[] { observer, hookStatus, elapsed, capabilities, callTime })
                label.ForeColor = desktopMode ? SecondaryInk : Color.FromArgb(71, 85, 105);
        }
        UpdateCaption();
        Invalidate(true);
    }

    private const int DwmCaptionColor = 35, DwmTextColor = 36;
    private const int DwmDefaultColor = -1;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    private void UpdateCaption()
    {
        if (!IsHandleCreated) return;
        int surface = desktopMode && !useHighContrast ? ColorTranslator.ToWin32(Fog) : DwmDefaultColor;
        int text = surface != DwmDefaultColor ? ColorTranslator.ToWin32(DesktopInk) : DwmDefaultColor;
        try
        {
            // Unsupported Windows versions reject these attributes and retain the system caption.
            if (DwmSetWindowAttribute(Handle, DwmCaptionColor, ref surface, sizeof(int)) >= 0 &&
                DwmSetWindowAttribute(Handle, DwmTextColor, ref text, sizeof(int)) < 0)
            {
                surface = DwmDefaultColor;
                DwmSetWindowAttribute(Handle, DwmCaptionColor, ref surface, sizeof(int));
            }
        }
        catch (DllNotFoundException) { }
        catch (EntryPointNotFoundException) { }
    }

    private static void ApplyControlPalette(Control parent, bool highContrast)
    {
        foreach (Control control in parent.Controls)
        {
            bool surface = control is Panel || control is TextBox || control is Label;
            control.BackColor = surface ? SurfaceColor(highContrast) : parent.BackColor;
            control.ForeColor = highContrast
                ? (surface ? SystemColors.WindowText : SystemColors.ControlText)
                : Color.FromArgb(30, 41, 59);
            if (!highContrast && control is Label && !control.Font.Bold)
                control.ForeColor = Color.FromArgb(71, 85, 105);
            if (control is Button)
            {
                control.BackColor = highContrast ? SystemColors.Control : Color.White;
                if (!highContrast) control.ForeColor = Color.FromArgb(30, 41, 59);
                Button button = (Button)control;
                button.FlatStyle = FlatStyle.Flat;
                button.UseVisualStyleBackColor = false;
                button.FlatAppearance.BorderColor = highContrast ? SystemColors.WindowText : Color.FromArgb(212, 222, 234);
                button.FlatAppearance.MouseOverBackColor = highContrast ? SystemColors.Control : Color.FromArgb(232, 240, 250);
                button.FlatAppearance.MouseDownBackColor = button.FlatAppearance.MouseOverBackColor;
                button.Padding = new Padding(4, 0, 4, 0);
            }
            ApplyControlPalette(control, highContrast);
        }
    }

    protected override void OnSystemColorsChanged(EventArgs e)
    {
        base.OnSystemColorsChanged(e);
        ApplyPalette(SystemInformation.HighContrast);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRectangle { internal int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("shcore.dll")]
    private static extern int SetProcessDpiAwareness(int awareness);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetricsForDpi(int metric, uint dpi);
    [DllImport("user32.dll")]
    private static extern bool AdjustWindowRectExForDpi(ref NativeRectangle bounds, int style,
        bool hasMenu, int extendedStyle, uint dpi);
    [DllImport("user32.dll")]
    private static extern bool AdjustWindowRectEx(ref NativeRectangle bounds, int style,
        bool hasMenu, int extendedStyle);

    private int ScrollBarSize(bool vertical)
    {
        try { return GetSystemMetricsForDpi(vertical ? 2 : 3, (uint)dpi); }
        catch (EntryPointNotFoundException)
        {
            return vertical ? SystemInformation.VerticalScrollBarWidth : SystemInformation.HorizontalScrollBarHeight;
        }
    }

    internal static void EnableNativeDpi()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; }
        catch (EntryPointNotFoundException) { }
        try { if (SetProcessDpiAwareness(2) == 0) return; }
        catch (DllNotFoundException) { }
        catch (EntryPointNotFoundException) { }
        SetProcessDPIAware();
    }

    [STAThread]
    private static void Main()
    {
        EnableNativeDpi();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new AgentStatusWindow());
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        if (!initialized) return;
        int nativeDpi;
        try { nativeDpi = (int)GetDpiForWindow(Handle); }
        catch (EntryPointNotFoundException)
        {
            using (Graphics graphics = CreateGraphics()) nativeDpi = (int)graphics.DpiX;
        }
        ApplyDpi(nativeDpi);
        UpdateCaption();
    }

    private int Px(int logicalPixels)
    {
        return (logicalPixels * dpi + BaselineDpi / 2) / BaselineDpi;
    }

    private Font PixelFont(string family, int size, FontStyle style)
    {
        return new Font(family, size * dpi / (float)BaselineDpi, style, GraphicsUnit.Pixel);
    }

    private void ApplyDpi(int newDpi)
    {
        if (newDpi <= 0 || (dpi == newDpi && bodyFont != null)) return;
        dpi = newDpi;
        string family = English ? "Segoe UI" : "Microsoft YaHei UI";
        Font[] previous = { bodyFont, titleFont, toolFont, monoFont, boldFont };
        arrangingSummary = true;
        try
        {
            SuspendLayout();
            bodyFont = PixelFont(family, 13, FontStyle.Regular);
            titleFont = PixelFont(family, 22, FontStyle.Bold);
            toolFont = PixelFont("Consolas", 23, FontStyle.Bold);
            monoFont = PixelFont("Consolas", 12, FontStyle.Regular);
            boldFont = PixelFont(family, 14, FontStyle.Bold);
            Font = bodyFont;
            chatHeading.Font = titleFont;
            task.Font = desktopMode ? toolFont : titleFont;
            identity.Font = callTime.Font = monoFont;
            capabilities.Font = desktopMode ? monoFont : bodyFont;
            callState.Font = connection.Font = reference.Font = boldFont;
            timelineHeading.Font = boldFont;
            expand.Font = desktopMode ? boldFont : bodyFont;
            timelineWidth = 0;
            ClientSize = new Size(Px(600), ClientSize.Height);
        }
        finally
        {
            ResumeLayout(false);
            arrangingSummary = false;
        }
        LayoutSummary();
        foreach (Font old in previous) if (old != null) old.Dispose();
    }

    private AgentStatusWindow()
    {
        Text = T("Agent task status", "Agent 任务状态");
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        ShowIcon = false;
        AutoScroll = true;
        TopMost = true;
        top.Text = T("Always on top", "置顶");
        top.Checked = true;
        top.CheckedChanged += delegate { TopMost = top.Checked; };
        hideEnded.Text = T("Hide ended", "隐藏已结束");
        hideEnded.CheckedChanged += delegate {
            if (displayedSnapshot != null) RenderSnapshot(displayedSnapshot);
        };
        closeWindow.Text = T("Close window", "关闭浮窗");
        closeWindow.Click += delegate {
            userCloseAction = true;
            Close();
        };
        expand.Click += delegate {
            expanded = !expanded;
            LayoutSummary();
        };
        ResetCopyFeedback();
        copyId.AccessibleName = T("Copy displayed call ID", "复制当前显示的调用 ID");
        copyId.TabStop = true;
        copyId.Click += delegate { CopyDisplayedId(); };
        details.Click += delegate {
            detailsOpen = !detailsOpen;
            LayoutSummary();
        };
        timeline.AutoScroll = true;
        timeline.TabStop = true;
        timeline.AccessibleName = T("Call history, latest first", "调用记录，最新在上");
        timelineHeading.Text = T("Call history", "调用记录");
        timelineEmpty.Text = T("No call records to show", "暂无可显示的调用记录");
        history.Multiline = true;
        history.ReadOnly = true;
        history.WordWrap = false;
        history.ScrollBars = ScrollBars.Both;
        history.BorderStyle = BorderStyle.None;
        history.AccessibleName = T("Copyable detailed records", "可复制详细记录");
        callCard.Controls.AddRange(new Control[] { callState, task, capabilities, callTime, copyId });
        Controls.AddRange(new Control[] { chatHeading, identity, callCard,
            communicationCaption, connection, confirmation, referenceCaption, reference, factRule,
            callRule, status, elapsed, observer, hookStatus, timelineHeading, timelineEmpty, timeline,
            details, footerRule, top, hideEnded, expand, closeWindow, history });
        chatHeading.Text = T("Agent status", "Agent 状态");
        chatHeading.AccessibleRole = AccessibleRole.StaticText;
        identity.TextAlign = ContentAlignment.TopRight;
        callTime.TextAlign = ContentAlignment.TopRight;
        foreach (Control parent in new Control[] { this, callCard })
            foreach (Control control in parent.Controls)
            {
                Label label = control as Label;
                if (label != null) label.UseMnemonic = false;
            }
        for (int i = 0; i < Controls.Count; i++) Controls[i].TabIndex = 10 + i;
        top.TabIndex = 0;
        hideEnded.TabIndex = 1;
        expand.TabIndex = 2;
        closeWindow.TabIndex = 3;
        timeline.TabIndex = 4;
        details.TabIndex = 5;
        history.TabIndex = 6;
        SetBridgeSummary(null);
        task.Text = T("Task: Unknown", "任务：未知");
        capabilities.Text = T("Selected: Unknown\r\nActual: Unknown", "所选：未知\r\n实际：未知");
        observer.Text = T("Real host observation: Not connected", "真实宿主观察：未连接");
        elapsed.Text = T("Self-reported elapsed (including waits): Unknown", "自报经过（含等待）：未知");
        initialized = true;
        ApplyDpi(BaselineDpi);
        ApplyPalette(SystemInformation.HighContrast);
        ClientSizeChanged += delegate { LayoutSummary(); };
        timer.Interval = 1000;
        timer.Tick += delegate {
            if (copyFeedbackUntil != DateTime.MinValue && DateTime.UtcNow >= copyFeedbackUntil)
                ResetCopyFeedback();
            if (desktopMode) return;
            string previous = elapsed.Text;
            UpdateElapsed();
            if (previous != elapsed.Text) LayoutSummary();
        };
        timer.Start();
        Shown += delegate {
            LayoutSummary();
            Signal("ATC_WINDOW_SHOWN_V1");
            Thread reader = new Thread(ReadInput);
            reader.IsBackground = true;
            reader.Start();
        };
        FormClosed += delegate {
            // A real UI action remains intentional if EOF races with FormClosed.
            // Internal shutdown never latches it; canceled closing clears it above.
            if (userCloseAction) Signal("ATC_WINDOW_USER_CLOSED_V1");
            lock (gate) { closing = true; latest = null; }
            timer.Stop();
            timer.Dispose();
        };
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing)
            foreach (Font font in new Font[] { bodyFont, titleFont, toolFont, monoFont, boldFont })
                if (font != null) font.Dispose();
    }

    private void ResetCopyFeedback()
    {
        copyId.Text = T("Copy ID", "复制 ID");
        copyId.AccessibleDescription = T("Copies the ID shown in the latest call summary.", "复制最近调用摘要中显示的 ID。");
        copyFeedbackUntil = DateTime.MinValue;
    }

    private void CopyDisplayedId()
    {
        string value = displayedCallId;
        if (!desktopMode || summaryHidden || value.Length == 0 || capabilities.Text != value || !copyId.Enabled)
            return;
        try
        {
            clipboardWriter(value);
            copyId.Text = T("Copied", "已复制");
        }
        catch (ExternalException) { copyId.Text = T("Busy · Retry", "剪贴板忙 · 重试"); }
        catch (ThreadStateException) { copyId.Text = T("Copy unavailable", "无法复制"); }
        copyId.AccessibleDescription = copyId.Text + T(". Activate to copy the displayed ID.", "。按下可复制当前显示的 ID。");
        copyFeedbackUntil = DateTime.UtcNow.AddSeconds(3);
    }

    private bool arrangingSummary;
    private Rectangle? dpiWorkingArea;

    private Size FrameSize()
    {
        // Derive the non-client frame without the form's transient scrollbars.
        CreateParams parameters = CreateParams;
        int style = parameters.Style & ~0x00300000; // WS_HSCROLL | WS_VSCROLL
        NativeRectangle bounds = new NativeRectangle();
        try
        {
            uint windowDpi = IsHandleCreated ? GetDpiForWindow(Handle) : BaselineDpi;
            if (AdjustWindowRectExForDpi(ref bounds, style, false, parameters.ExStyle, windowDpi))
                return new Size(bounds.Right - bounds.Left, bounds.Bottom - bounds.Top);
        }
        catch (EntryPointNotFoundException) { }
        AdjustWindowRectEx(ref bounds, style, false, parameters.ExStyle);
        return new Size(bounds.Right - bounds.Left, bounds.Bottom - bounds.Top);
    }

    private void LayoutSummary()
    {
        if (!initialized || arrangingSummary) return;
        LayoutSummaryIn(dpiWorkingArea ?? (IsHandleCreated ? Screen.FromControl(this) : Screen.PrimaryScreen).WorkingArea);
    }

    private void LayoutSummaryIn(Rectangle area)
    {
        if (arrangingSummary || WindowState == FormWindowState.Minimized) return;
        arrangingSummary = true;
        SuspendLayout();
        try
        {
            Size frame = FrameSize();
            int outerWidth = Math.Min(Px(600) + frame.Width, area.Width);
            int contentWidth = Math.Max(1, outerWidth - frame.Width);
            int available = Math.Max(1, area.Height - frame.Height);
            int bottom = ArrangeSummary(contentWidth, available);
            if (bottom + Px(10) > available)
                bottom = ArrangeSummary(Math.Max(1, contentWidth - ScrollBarSize(true)),
                    available);
            int outerHeight = Math.Min(area.Height, bottom + Px(10) + frame.Height);
            SetBounds(
                Math.Max(area.Left, Math.Min(Left, area.Right - outerWidth)),
                Math.Max(area.Top, Math.Min(Top, area.Bottom - outerHeight)),
                outerWidth, outerHeight);
            AutoScrollMinSize = new Size(0, bottom + Px(10));
        }
        finally
        {
            ResumeLayout(true);
            arrangingSummary = false;
        }
    }

    private int ArrangeSummary(int width, int available)
    {
        int offsetY = AutoScrollPosition.Y;
        int left = Math.Min(Px(22), width / 4), gap = Px(8), inner = Math.Max(1, width - 2 * left);
        int headingY = Px(desktopMode ? 9 : 16) + offsetY;
        chatHeading.Font = desktopMode ? boldFont : titleFont;
        int idWidth = identity.Text.Length == 0 ? 0 :
            Math.Min(inner / 2, TextRenderer.MeasureText(identity.Text, identity.Font).Width);
        int headingBottom = PlaceLabel(chatHeading, left, headingY, inner - idWidth);
        int identityBottom = PlaceLabel(identity, left + inner - idWidth,
            headingY + Px(desktopMode ? 0 : 5), idWidth);

        int cardY = Math.Max(headingBottom, identityBottom) + Px(desktopMode ? 5 : 10);
        int inset = Px(desktopMode ? 13 : 17), cardWidth = Math.Max(1, inner - 2 * inset);
        int badgeWidth = callState.Text.Length == 0 ? 0 :
            Math.Min(cardWidth / 2, TextRenderer.MeasureText(callState.Text, callState.Font).Width + Px(16));
        int titleY = Px(desktopMode ? 8 : 22);
        callState.Visible = badgeWidth > 0;
        callState.SetBounds(inset + cardWidth - badgeWidth, titleY, badgeWidth, Px(24));
        int titleBottom = PlaceLabel(task, inset, titleY, cardWidth - (badgeWidth > 0 ? badgeWidth + gap : 0));
        int metaY = Math.Max(titleBottom, badgeWidth > 0 ? callState.Bottom : 0) + Px(desktopMode ? 2 : 8);
        int timeWidth = callTime.Text.Length == 0 ? 0 :
            Math.Min(cardWidth / 2, TextRenderer.MeasureText(callTime.Text, callTime.Font).Width + gap);
        string copySource = desktopMode && !summaryHidden ? capabilities.Text : "";
        if (copySource != displayedCallId)
        {
            displayedCallId = copySource;
            ResetCopyFeedback();
        }
        bool canCopy = displayedCallId.Length != 0;
        copyId.Visible = copyId.Enabled = canCopy;
        int copyWidth = Math.Min(cardWidth, TextRenderer.MeasureText(
            T("Busy · Retry", "剪贴板忙 · 重试"), copyId.Font).Width + Px(16));
        int copyHeight = Px(25);
        int idAvailable = Math.Max(1, cardWidth - timeWidth);
        bool shareMeta = canCopy && idAvailable >= copyWidth + gap + Px(72);
        int idLimit = shareMeta ? idAvailable - copyWidth - gap : idAvailable;
        int idWidthUsed = shareMeta ? Math.Min(idLimit,
            TextRenderer.MeasureText(capabilities.Text, capabilities.Font).Width) : idLimit;
        int callBottom = PlaceLabel(capabilities, inset, metaY, idWidthUsed);
        int timeBottom = PlaceLabel(callTime, inset + cardWidth - timeWidth, metaY, timeWidth);
        int cardBottom = Math.Max(callBottom, timeBottom);
        if (shareMeta)
        {
            int idHeight = callBottom - metaY;
            int timeHeight = timeBottom - metaY;
            cardBottom = Math.Max(cardBottom, metaY + copyHeight);
            capabilities.Top += Math.Max(0, (copyHeight - idHeight) / 2);
            callTime.Top += Math.Max(0, (copyHeight - timeHeight) / 2);
            copyId.SetBounds(inset + idWidthUsed + gap, Math.Max(metaY, cardBottom - copyHeight), copyWidth, copyHeight);
        }
        else
        {
            copyId.SetBounds(inset, cardBottom, copyWidth, copyHeight);
            if (canCopy) cardBottom = copyId.Bottom;
        }
        callCard.SetBounds(left, cardY, inner, cardBottom + Px(desktopMode ? 7 : 14));

        int factsY = callCard.Bottom + Px(desktopMode ? 7 : 14);
        int column = (inner - 2 * gap) / 2;
        bool twoColumns = column >= Px(215);
        int factWidth = twoColumns ? column : inner;
        int firstBottom = PlaceLabel(communicationCaption, left, factsY, factWidth);
        firstBottom = PlaceLabel(connection, left, firstBottom, factWidth);
        firstBottom = PlaceLabel(confirmation, left, firstBottom, factWidth);
        int referenceX = twoColumns ? left + column + 2 * gap : left;
        int referenceY = twoColumns ? factsY : firstBottom + gap;
        int referenceBottom = PlaceLabel(referenceCaption, referenceX, referenceY, factWidth);
        referenceBottom = PlaceLabel(reference, referenceX, referenceBottom, factWidth);
        factRule.Visible = twoColumns;
        factRule.SetBounds(left + column + gap, factsY, 1, Math.Max(firstBottom, referenceBottom) - factsY);
        callRule.SetBounds(left, Math.Max(firstBottom, referenceBottom) + gap, inner, 1);

        int bottom = callRule.Bottom + gap;
        foreach (Label label in new Label[] { status, observer, hookStatus })
            bottom = PlaceLabel(label, left, bottom, inner);
        if (desktopMode) elapsed.Hide();
        else bottom = PlaceLabel(elapsed, left, bottom, inner);

        bool showTimeline = expanded && desktopMode;
        bool showDetails = expanded && (!desktopMode || detailsOpen);
        timelineHeading.Visible = timeline.Visible = details.Visible = showTimeline;
        bool emptyTimeline = timelineEntries.Count == 0;
        timelineEmpty.Visible = showTimeline && emptyTimeline;
        history.Visible = showDetails;
        expand.Text = expanded ? T("Collapse history", "收起记录") : T("Expand history", "展开记录");
        details.Text = detailsOpen ? T("Hide details", "隐藏详情") : T("Details", "详细记录");
        if (!showTimeline)
        {
            timeline.SetBounds(left, bottom, inner, 0);
            timelineHeading.Height = timelineEmpty.Height = details.Height = 0;
        }
        if (showTimeline)
        {
            bottom += Px(5);
            int detailsWidth = ButtonWidth(details);
            details.SetBounds(left + inner - detailsWidth, bottom, detailsWidth, Px(26));
            PlaceLabel(timelineHeading, left, bottom + Px(3), inner - detailsWidth - gap);
            int timelineY = Math.Max(details.Bottom, timelineHeading.Bottom) + gap;
            if (emptyTimeline)
                bottom = PlaceLabel(timelineEmpty, left, timelineY, inner);
            else
            {
                int limit = Math.Min(Px(164), Math.Max(Px(80), available - (timelineY - offsetY) - Px(70)));
                timeline.SetBounds(left, timelineY, inner, limit);
                LayoutTimeline();
                timeline.Height = Math.Min(limit, timeline.AutoScrollMinSize.Height);
                bottom = timeline.Bottom;
            }
            if (emptyTimeline) timeline.SetBounds(left, bottom, inner, 0);
            else timelineEmpty.Height = 0;
            LayoutTimeline();
        }
        if (showDetails)
        {
            history.SetBounds(left, bottom + gap, inner, Px(128));
            bottom = history.Bottom;
        }
        else history.SetBounds(left, bottom, inner, 0);

        footerRule.SetBounds(left, bottom + gap, inner, 1);
        int y = footerRule.Bottom + gap;
        int x = left;
        int actionHeight = Px(34);
        int right = left + inner;
        foreach (Control control in new Control[] { top, hideEnded, expand, closeWindow })
        {
            int controlWidth = Math.Min(inner, ButtonWidth(control));
            if (control == expand && x + controlWidth + gap + ButtonWidth(closeWindow) <= right)
                x = right - controlWidth - gap - ButtonWidth(closeWindow);
            if (x > left && x + controlWidth > right)
            {
                x = left;
                y += actionHeight + gap;
            }
            control.SetBounds(x, y, controlWidth, actionHeight);
            x += controlWidth + gap;
        }
        return y + actionHeight - offsetY;
    }

    private int ButtonWidth(Control control)
    {
        return TextRenderer.MeasureText(control.Text, control.Font).Width +
            (control is CheckBox ? Px(40) : Px(28));
    }

    private void LayoutTimeline()
    {
        int width = timeline.Width;
        if (timelineWidth == width) return;
        timelineWidth = width;
        int scroll = -timeline.AutoScrollPosition.Y;
        timeline.SuspendLayout();
        try
        {
            timeline.AutoScrollPosition = Point.Empty;
            while (timeline.Controls.Count != 0) timeline.Controls[0].Dispose();
            int left = Px(76), trackWidth = Px(16), contentX = left + trackWidth + Px(8);
            int contentWidth = Math.Max(1, width - contentX - ScrollBarSize(true));
            int y = 0;
            for (int i = 0; i < timelineEntries.Count; i++)
            {
                TimelineEntry entry = timelineEntries[i];
                Panel row = new Panel { BackColor = timeline.BackColor, ForeColor = timeline.ForeColor };
                Label time = TimelineLabel(row, LocalTime(entry.Time), monoFont);
                Label action = TimelineLabel(row, entry.Action, bodyFont);
                Label technical = TimelineLabel(row, entry.Event, monoFont);
                Label id = TimelineLabel(row, entry.CallId, monoFont);
                Label tool = TimelineLabel(row, entry.Tool, boldFont);
                if (!useHighContrast)
                    foreach (Label label in new Label[] { time, technical, id, action })
                        label.ForeColor = SecondaryInk;
                int timeBottom = PlaceLabel(time, 0, Px(1), left - Px(5));
                int gap = Px(7);
                int toolWidth = TextRenderer.MeasureText(tool.Text, tool.Font).Width;
                int actionWidth = TextRenderer.MeasureText(action.Text, action.Font).Width;
                bool inline = tool.Text.Length > 0 && toolWidth + gap + actionWidth <= contentWidth;
                int bottom = PlaceLabel(tool, contentX, 0, inline ? toolWidth : contentWidth);
                bottom = Math.Max(bottom, PlaceLabel(action, inline ? contentX + toolWidth + gap : contentX,
                    inline ? Px(1) : bottom, inline ? contentWidth - toolWidth - gap : contentWidth));
                int eventWidth = TextRenderer.MeasureText(technical.Text, technical.Font).Width;
                bool inlineId = id.Text.Length != 0 && eventWidth + gap + Px(72) <= contentWidth;
                int metadataY = bottom + Px(1);
                bottom = PlaceLabel(technical, contentX, metadataY, inlineId ? eventWidth : contentWidth);
                bottom = Math.Max(bottom, PlaceLabel(id, inlineId ? contentX + eventWidth + gap : contentX,
                    inlineId ? metadataY : bottom, inlineId ? contentWidth - eventWidth - gap : contentWidth));
                int height = Math.Max(bottom, timeBottom) + Px(6);
                TimelineTrack track = new TimelineTrack {
                    First = i == 0, Last = i == timelineEntries.Count - 1,
                    Running = entry.Event == "PreToolUse", BackColor = timeline.BackColor
                };
                track.SetBounds(left, 0, trackWidth, height);
                row.Controls.Add(track);
                row.SetBounds(0, y, contentX + contentWidth, height);
                timeline.Controls.Add(row);
                y += height;
            }
            timeline.AutoScrollMinSize = new Size(0, y);
        }
        finally { timeline.ResumeLayout(true); }
        timeline.AutoScrollPosition = new Point(0, scroll);
    }

    private static Label TimelineLabel(Control parent, string text, Font font)
    {
        Label label = new Label { Text = text, Font = font, UseMnemonic = false,
            BackColor = parent.BackColor, ForeColor = parent.ForeColor };
        parent.Controls.Add(label);
        return label;
    }

    private static DateTimeOffset? EventTime(Dictionary<string, object> item, bool host)
    {
        DateTimeOffset time;
        string value = Get(item, host ? "at" : "recordedAt") as string;
        return DateTimeOffset.TryParseExact(value, UtcFormats, CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out time) ? (DateTimeOffset?)time : null;
    }

    private static DateTimeOffset? SummaryTime(Dictionary<string, object> item, IEnumerable entries)
    {
        if (TextOf(item, "source") != "codex-observer" || entries == null) return EventTime(item, true);
        string received = OptionalText(item, "receivedAt");
        string key = Identity(item, true);
        if (received.Length == 0 || key == null) return EventTime(item, true);
        DateTimeOffset? matched = null;
        bool found = false;
        int count = 0;
        foreach (object entry in entries)
        {
            if (++count > 100) break;
            Dictionary<string, object> row = Map(entry);
            if (OptionalText(row, "receivedAt") == received && Identity(row, true) == key &&
                TextOf(row, "state") == TextOf(item, "state"))
            {
                matched = EventTime(row, true);
                found = true;
            }
        }
        return found ? matched : EventTime(item, true);
    }

    private static string LocalTime(DateTimeOffset? time)
    {
        return time.HasValue ? time.Value.ToLocalTime().ToString("HH:mm:ss", CultureInfo.InvariantCulture) : "";
    }

    private static TimelineEntry MakeTimelineEntry(Dictionary<string, object> item, bool host)
    {
        string type = TextOf(item, "source") == "host-hook" ? Get(item, "event") as string : "";
        if (type != "PreToolUse" && type != "PostToolUse") type = "";
        string state = TextOf(item, "state");
        string action = !host ? State(state) :
            state == "running" ? T("Call started", "开始调用") :
            state == "returned" ? T("Call returned", "调用已返回") : State(state);
        if (!host) type = T("Agent self-report", "Agent自报");
        else if (TextOf(item, "source") == "codex-observer") type = T("Observer", "观察器");
        else if (type.Length == 0) type = "Hook";
        if (!host && state == "user_feedback")
        {
            action = Quality(TextOf(item, "userVerdict"));
            type = T("User feedback (relayed by Agent)", "用户反馈（由 Agent 转述）");
        }
        string tool = host ? HostTool(item) : OptionalText(item, "capabilityId");
        return new TimelineEntry { Time = EventTime(item, host), Action = action, Event = type,
            CallId = OptionalText(item, "callId"), Tool = tool };
    }

    private static int PlaceLabel(Label label, int x, int y, int width)
    {
        label.Visible = label.Text.Length != 0;
        label.SetBounds(x, y, Math.Max(1, width), 0);
        if (label.Text.Length != 0) label.Height = MeasureLabel(label) + 2;
        return label.Bottom;
    }

    private static int MeasureLabel(Label label)
    {
        return TextRenderer.MeasureText(label.Text.Length == 0 ? " " : label.Text, label.Font,
            new Size(label.Width, Int32.MaxValue),
            TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl).Height;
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

    private static string AdoptionCapability(Dictionary<string, object> card, string prefix, bool showId)
    {
        string name = TextOf(card, prefix + "CapabilityName");
        string id = OptionalText(card, prefix + "CapabilityId");
        return showId && id.Length > 0 && name != id ? name + " (" + id + ")" : name;
    }

    private static string OptionalText(Dictionary<string, object> data, string key)
    {
        string value = Get(data, key) as string;
        return value == null || value.Length > 160 ? "" : value;
    }

    private static string TextOf(Dictionary<string, object> data, string key)
    {
        string value = Get(data, key) as string;
        return value == null || value.Length > 160 ? T("Unknown", "未知") : value;
    }

    private static string State(string value)
    {
        switch (value)
        {
            case "selected": return T("Selected (execution unknown)", "已选择（执行未知）");
            case "needs_check": return T("Needs verification", "待核验");
            case "running": return T("Running", "运行中");
            case "waiting": return T("Waiting", "等待");
            case "cancelled": return T("Cancellation recorded", "已记录取消");
            case "succeeded": return T("Succeeded", "成功");
            case "failed": return T("Failed", "失败");
            case "not_run": return T("Not run", "未执行");
            case "returned": return T("Returned", "已返回");
            case "recorded": return T("Recorded", "已记录");
            case "denied": return T("Denied", "已拒绝");
            case "observing": return T("Observing", "观察中");
            case "starting": return T("Connecting", "连接中");
            case "stopping": return T("Stopping", "停止中");
            case "stopped": return T("Stopped", "已停止");
            case "error": return T("Observation failed", "观察失败");
            case "unconnected": return T("Not connected", "未连接");
            default: return T("Unknown", "未知");
        }
    }

    private static string Reason(string value)
    {
        switch (value)
        {
            case "none": return T("None", "无");
            case "awaiting_tool": return T("Waiting for tool", "等待工具");
            case "awaiting_user": return T("Waiting for user", "等待用户");
            case "permission_required": return T("Waiting for approval (permission required)", "等待许可");
            case "dependency_unavailable": return T("Dependency unavailable", "依赖不可用");
            case "tool_error": return T("Tool error", "工具错误");
            case "user_cancelled": return T("User cancelled", "用户取消");
            default: return T("Unknown", "未知");
        }
    }

    private static string Quality(string value)
    {
        return value == "meets_requirement" ? T("Meets requirements", "符合要求") :
            value == "does_not_meet" ? T("Does not meet requirements", "不符合要求") :
            T("Not assessed", "未评价");
    }

    private static string SourceScope(Dictionary<string, object> item)
    {
        if (TextOf(item, "source") == "host-hook")
            return T("This chat's received Hook metadata", "本聊天已收到的 Hook 元数据");
        return TextOf(item, "scope") == "thread_tail"
            ? T("This chat's tail · Turn unknown", "本聊天末尾 · 轮次未知")
            : T("Latest 20 turns", "最近20轮");
    }

    private static bool IsHost(Dictionary<string, object> item)
    {
        return TextOf(item, "source") == "codex-observer" || TextOf(item, "source") == "host-hook";
    }

    private static string HookSource()
    {
        return T("Host Hook / local metadata, IPC unauthenticated", "宿主 Hook / 本机元数据、IPC 未认证");
    }

    private static string ObservationSource(Dictionary<string, object> item)
    {
        return TextOf(item, "source") == "host-hook"
            ? HookSource()
            : T("Real host observation", "真实宿主观察");
    }

    private static string HostTool(Dictionary<string, object> item)
    {
        string server = Get(item, "serverName") as string;
        string tool = Get(item, "toolName") as string;
        if (server != null && tool != null) return server + " / " + tool;
        return tool ?? TextOf(item, "capabilityId");
    }

    private static string SourceDuration(Dictionary<string, object> item)
    {
        object value = Get(item, "durationMs");
        return value == null ? T("Unknown", "未知") :
            Convert.ToString(value, CultureInfo.InvariantCulture) + " ms";
    }

    private static bool IsTerminal(Dictionary<string, object> item)
    {
        switch (Get(item, "state") as string)
        {
            case "succeeded":
            case "failed":
            case "cancelled":
            case "not_run":
            case "returned":
            case "denied": return true;
            default: return false;
        }
    }

    private static string Identity(Dictionary<string, object> item, bool host)
    {
        if (!host)
        {
            string selection = Get(item, "selectionId") as string;
            return string.IsNullOrWhiteSpace(selection) ? null : "agent:" + selection;
        }
        string thread = Get(item, "threadId") as string;
        string capability = Get(item, "capabilityId") as string;
        string call = Get(item, "callId") as string;
        object turn;
        if (string.IsNullOrWhiteSpace(thread) || string.IsNullOrWhiteSpace(capability) ||
            string.IsNullOrWhiteSpace(call) || item == null ||
            !item.TryGetValue("turnId", out turn) || (turn != null && !(turn is string)))
            return null;
        return "host:" + new JavaScriptSerializer().Serialize(
            new object[] { thread, turn, capability, call });
    }

    private static void AddEnded(HashSet<string> ended, Dictionary<string, object> item, bool host)
    {
        if (!IsTerminal(item)) return;
        string identity = Identity(item, host);
        if (identity != null) ended.Add(identity);
    }

    private bool IsHidden(Dictionary<string, object> item, bool host, HashSet<string> ended)
    {
        if (!hideEnded.Checked) return false;
        string identity = Identity(item, host);
        return IsTerminal(item) || (identity != null && ended.Contains(identity));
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

    private void SetBridgeSummary(Dictionary<string, object> bridge)
    {
        string[] lines = BridgeText(bridge).Split(new string[] { "\r\n" }, StringSplitOptions.None);
        string[] communication = lines[0].Split(new string[] { " · " }, StringSplitOptions.None);
        string[] agentReference = lines[1].Split(new string[] { " · " }, StringSplitOptions.None);
        communicationCaption.Text = desktopMode ? T("Assistant communication", "助手通信") : "";
        referenceCaption.Text = desktopMode ? T("Current Agent reference", "当前 Agent 引用") : "";
        connection.Text = desktopMode ? communication[0].Substring(T("Assistant communication: ", "助手通信：").Length) :
            communication[0];
        reference.Text = desktopMode ? agentReference[0].Substring(T("Current Agent reference: ", "当前 Agent 引用：").Length) :
            agentReference[0];
        confirmation.Text = desktopMode ? "" : communication[1];
    }

    internal static Dictionary<string, object> ParseSnapshot(string line)
    {
        try
        {
            if (line == null || line.Length > 102400 || new UTF8Encoding(false, true).GetByteCount(line) + 1 > 102400) return null;
            JavaScriptSerializer parser = new JavaScriptSerializer();
            parser.MaxJsonLength = 102400; parser.RecursionLimit = 24;
            Dictionary<string, object> snapshot = Map(parser.DeserializeObject(line));
            if (snapshot == null || (snapshot.ContainsKey("bridge") && !ValidBridge(Get(snapshot, "bridge"), false))) return null;
            return snapshot;
        }
        catch { return null; }
    }

    private void ReadInput()
    {
        try
        {
            using (StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true)))
            {
                StringBuilder line = new StringBuilder();
                bool oversized = false;
                int character;
                while ((character = input.Read()) != -1)
                {
                    if (character != '\n')
                    {
                        if (!oversized && line.Length < 102400) line.Append((char)character);
                        else { oversized = true; line.Length = 0; }
                        continue;
                    }
                    if (!oversized)
                    {
                        try
                        {
                            Dictionary<string, object> snapshot = ParseSnapshot(line.ToString());
                            if (snapshot != null) QueueSnapshot(snapshot);
                        }
                        catch { /* Malformed data is not displayed. */ }
                    }
                    oversized = false;
                    line.Length = 0;
                }
            }
        }
        catch { /* Fixed failure behavior: close the display without diagnostic contents. */ }
        try { if (!IsDisposed) BeginInvoke(new Action(Close)); } catch { }
    }

    private void QueueSnapshot(Dictionary<string, object> snapshot)
    {
        lock (gate)
        {
            if (closing) return;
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
        lock (gate)
        {
            if (closing) return;
            snapshot = latest;
            latest = null;
            scheduled = false;
        }
        if (snapshot == null) return;
        displayedSnapshot = snapshot;
        RenderSnapshot(snapshot);
    }

    private void RenderSnapshot(Dictionary<string, object> snapshot)
    {
        try
        {
            if (snapshot.ContainsKey("bridge") && !ValidBridge(Get(snapshot, "bridge"), false)) return;
            Dictionary<string, object> bridge = Map(Get(snapshot, "bridge"));
            current = Map(Get(snapshot, "current"));
            bool nextDesktopMode = TextOf(snapshot, "displayMode") == "desktop";
            if (nextDesktopMode != desktopMode)
            {
                desktopMode = nextDesktopMode;
                ApplyPalette(useHighContrast);
            }
            Text = desktopMode ? T("Single chat", "单聊浮窗") : T("Agent task status", "Agent 任务状态");
            task.Font = desktopMode ? toolFont : titleFont;
            capabilities.Font = desktopMode ? monoFont : bodyFont;
            SetBridgeSummary(bridge);
            hostCurrent = Map(Get(snapshot, "hostCurrent"));
            Dictionary<string, object> hookCurrent = Map(Get(snapshot, "hookCurrent"));
            if (desktopMode && hookCurrent != null) hostCurrent = hookCurrent;
            IEnumerable entries = Get(snapshot, "history") as IEnumerable;
            HashSet<string> ended = new HashSet<string>(StringComparer.Ordinal);
            if (hideEnded.Checked)
            {
                AddEnded(ended, current, false);
                AddEnded(ended, hostCurrent, true);
                if (entries != null)
                {
                    int scanned = 0;
                    foreach (object entry in entries)
                    {
                        if (++scanned > 100) break;
                        Dictionary<string, object> item = Map(entry);
                        AddEnded(ended, item, IsHost(item));
                    }
                }
            }
            bool agentHidden = IsHidden(current, false, ended);
            summaryHidden = desktopMode ? IsHidden(hostCurrent, true, ended) : agentHidden;
            task.Text = T("Task: ", "任务：") + TextOf(current, "taskLabel");
            capabilities.Text = (Get(current, "switchFromName") is string
                ? T("Switched: ", "换选：") + TextOf(current, "switchFromName") + " → " +
                    TextOf(current, "selectedCapabilityName")
                : T("Selected: ", "所选：") + TextOf(current, "selectedCapabilityName")) +
                T("\r\nActual: ", "\r\n实际：") + TextOf(current, "actualCapabilityName");
            string quality = TextOf(current, "quality");
            string qualityText = Quality(quality);
            object match = Get(current, "matchesSelection");
            status.Text = T("Agent self-report · ", "Agent自报 · ") + State(TextOf(current, "state")) +
                T(" · Reason: ", " · 原因：") + Reason(TextOf(current, "reason")) +
                T("\r\nQuality: ", "\r\n质量：") + qualityText +
                T(" · Matches selection: ", " · 采用一致：") +
                (match is bool ? ((bool)match ? T("Yes", "是") : T("No", "否")) : T("Unknown", "未知"));
            if (Get(current, "cancelledAt") is string)
                status.Text += T(" · Cancellation recorded (does not trigger host interruption)",
                    " · 曾记录取消（不代表宿主中断）");

            callState.Text = "";
            callTime.Text = "";
            string sourceDetails = "";
            if (desktopMode)
            {
                string exactTool = OptionalText(hostCurrent, "toolName");
                task.Text = hostCurrent == null ? T("No call observed", "暂无调用记录") :
                    !String.IsNullOrWhiteSpace(exactTool) ? exactTool : HostTool(hostCurrent);
                capabilities.Text = OptionalText(hostCurrent, "callId");
                callTime.Text = LocalTime(SummaryTime(hostCurrent, entries));
                callState.Text = hostCurrent == null ? "" : State(TextOf(hostCurrent, "state"));
                ((CallBadge)callState).Running = TextOf(hostCurrent, "state") == "running";
                status.Text = hostCurrent == null ? "" : T("Event source: ", "事件来源：") + ObservationSource(hostCurrent);
                sourceDetails = hostCurrent == null ? "" : status.Text +
                    T(" · Scope: ", " · 范围：") + SourceScope(hostCurrent) +
                    (TextOf(hostCurrent, "ordering") == "unknown"
                        ? T(" · Ordering unknown", " · 先后未知") : "");
            }
            if (summaryHidden)
            {
                task.Text = T("Latest ended summary hidden", "最近已结束摘要已隐藏");
                capabilities.Text = "";
                callState.Text = "";
                status.Text = callTime.Text = sourceDetails = "";
            }
            Dictionary<string, object> source = Map(Get(snapshot, "observer"));
            string threadId = Get(source, "threadId") as string;
            Guid thread;
            chatHeading.Text = desktopMode ? T("Current chat", "当前聊天") : T("Agent status", "Agent 状态");
            identity.Text = desktopMode && threadId != null && threadId.Length == 36 &&
                Guid.TryParseExact(threadId, "D", out thread) && thread != Guid.Empty
                ? "# " + thread.ToString("D").Substring(24)
                : "";
            Dictionary<string, object> coverage = Map(Get(source, "coverage"));
            Dictionary<string, object> raw = Map(Get(coverage, "raw"));
            observer.Text = T("Real host observation: ", "真实宿主观察：") +
                State(TextOf(source, "state")) + (desktopMode ? "" :
                T(" · Last read: ", " · 最近读取：") + TextOf(source, "lastReadAt"));
            Dictionary<string, object> hook = Map(Get(snapshot, "hook"));
            string hookText = "";
            if (hook != null)
            {
                hookText = (!summaryHidden && desktopMode && TextOf(hostCurrent, "source") == "host-hook"
                    ? "Hook" : HookSource()) +
                    (TextOf(hook, "state") == "unverified" ? T(" · Awaiting verification", " · 待核验") :
                        T(" · Recent event (not a live connection)", " · 最近事件（不代表实时连接）")) +
                    T(" · Last Hook emitted: ", " · 最近 Hook 发出：") + TextOf(hook, "lastEventAt");
                if (Get(hook, "capacityLimited") is bool && (bool)Get(hook, "capacityLimited"))
                    hookText += "\r\n" + T("Hook call capacity reached; coverage incomplete. Recover on next turn.",
                        "Hook 调用容量已满，覆盖不完整；下一轮恢复。");
            }
            bool capacityLimited = Get(hook, "capacityLimited") is bool && (bool)Get(hook, "capacityLimited");
            hookStatus.Text = !desktopMode ? hookText : capacityLimited ?
                T("Hook call capacity reached; coverage incomplete. Recover on next turn.",
                    "Hook 调用容量已满，覆盖不完整；下一轮恢复。") : "";
            if (desktopMode && status.Text.Length == 0 && hook != null)
                status.Text = T("Event source: Host Hook · Local metadata, IPC unauthenticated",
                    "事件来源：宿主 Hook · 本机元数据，IPC 未认证");
            UpdateElapsed();
            StringBuilder records = new StringBuilder();
            records.AppendLine(BridgeText(bridge));
            records.AppendLine(task.Text + (callState.Text.Length == 0 ? "" : " · " + callState.Text));
            records.AppendLine(capabilities.Text);
            records.AppendLine(desktopMode ? sourceDetails : status.Text);
            if (desktopMode && !summaryHidden && hostCurrent != null && HostTool(hostCurrent) != task.Text)
                records.AppendLine(HostTool(hostCurrent));
            records.AppendLine(elapsed.Text);
            if (hookText.Length > 0) records.AppendLine(hookText);
            if (desktopMode && hostCurrent != null && !summaryHidden)
            {
                records.AppendLine(T("Call ID: ", "调用 ID：") + capabilities.Text);
                records.AppendLine(T("Source time: ", "源时间：") + TextOf(hostCurrent, "at") +
                    T(" · Received at: ", " · 接收时间：") + TextOf(hostCurrent, "receivedAt"));
                records.AppendLine(T("Source start: ", "源开始：") + TextOf(hostCurrent, "startedAt") +
                    T(" · Source end: ", " · 源结束：") + TextOf(hostCurrent, "completedAt"));
            }
            records.AppendLine();
            if (desktopMode)
            {
                bool localAdoption = Object.Equals(Get(snapshot, "adoptionIpcAuthenticated"), false);
                if (localAdoption)
                    records.AppendLine(T("Agent self-report · local IPC is unauthenticated",
                        "Agent 自报 · 本机 IPC 未认证"));
                if (agentHidden)
                    records.AppendLine(T("Latest ended summary hidden", "最近已结束摘要已隐藏"));
                else
                {
                records.AppendLine(T("Agent self-reported task: ", "Agent自报任务：") +
                    TextOf(current, "taskLabel"));
                records.AppendLine(T("Selected: ", "所选：") + AdoptionCapability(current, "selected", localAdoption) +
                    T(" · Actual: ", " · 实际：") + AdoptionCapability(current, "actual", localAdoption));
                records.AppendLine(T("Self-reported result: ", "自报结果：") +
                    State(TextOf(current, "state")) +
                    T(" · Reason: ", " · 原因：") + Reason(TextOf(current, "reason")) +
                    T(" · Quality: ", " · 质量：") + qualityText +
                    T(" · Matches selection: ", " · 采用一致：") +
                    (match is bool ? ((bool)match ? T("Yes", "是") : T("No", "否")) : T("Unknown", "未知")));
                if (!localAdoption) records.AppendLine(T("Self-reported start: ", "自报开始：") + TextOf(current, "startedAt") +
                    T(" · Self-reported end: ", " · 自报结束：") + TextOf(current, "endedAt"));
                }
                records.AppendLine(T("The latest real call record does not mean only one call is running.",
                    "最近真实调用记录不代表只有一项调用正在运行。"));
                records.AppendLine();
            }
            timelineHeading.Text = T("Call history", "调用记录");
            if (current != null && !agentHidden)
            {
                string userFeedback = Get(current, "userVerdict") is string
                    ? T("User feedback (relayed by Agent): ", "用户反馈（由 Agent 转述）：") + Quality(TextOf(current, "userVerdict"))
                    : T("No user feedback yet", "尚无用户反馈");
                records.AppendLine(userFeedback);
                timelineHeading.Text += "\r\n" + T("Agent quality: ", "Agent 自评：") + qualityText + "\r\n" + userFeedback;
            }
            records.AppendLine(T("Real host observation · Explicit scope: ", "真实宿主观察 · 明确范围：") +
                TextOf(source, "threadId"));
            records.AppendLine(T("Last read: ", "最近读取：") + TextOf(source, "lastReadAt") +
                T(" · Latest 20 turns / additional trailing 2 MiB; may be incomplete",
                    " · 最近20轮 / 补充末尾2MiB，可能不完整"));
            records.AppendLine(T("Covered turns: ", "覆盖轮数：") +
                Convert.ToString(Get(coverage, "turnCount"), CultureInfo.InvariantCulture) +
                T(" · Additional source available: ", " · 补充可用：") +
                Convert.ToString(Get(raw, "available"), CultureInfo.InvariantCulture) +
                T(" · Truncated: ", " · 截断：") +
                Convert.ToString(Get(raw, "truncated"), CultureInfo.InvariantCulture));
            records.AppendLine(T("Observation error: ", "观察错误：") + TextOf(source, "lastErrorCode") +
                T(" · Cleanup failed: ", " · 清理失败：") +
                Convert.ToString(Get(source, "cleanupFailed"), CultureInfo.InvariantCulture));
            if (desktopMode)
                records.AppendLine(T("This chat's tail records with unknown turn: ", "本聊天末尾轮次未知记录：") +
                    Convert.ToString(Get(raw, "unscopedItems"), CultureInfo.InvariantCulture));
            records.AppendLine(T("Tool returned does not mean success; an unknown source duration is not estimated from receive times.",
                "工具已返回不代表成功；源持续时间未知时不使用接收时间推算。"));
            var nextTimeline = new List<TimelineEntry>();
            bool visibleHook = false;
            int count = 0;
            if (entries != null)
            {
                foreach (object entry in entries)
                {
                    if (++count > 100) break;
                    Dictionary<string, object> item = Map(entry);
                    if (item == null) continue;
                    bool host = IsHost(item);
                    if (IsHidden(item, host, ended)) continue;
                    if (desktopMode)
                    {
                        nextTimeline.Add(MakeTimelineEntry(item, host));
                        visibleHook |= TextOf(item, "source") == "host-hook";
                    }
                    records.AppendLine();
                    if (!host && TextOf(item, "state") == "user_feedback")
                    {
                        records.AppendLine(T("User feedback (relayed by Agent): ", "用户反馈（由 Agent 转述）：") +
                            Quality(TextOf(item, "userVerdict")) + " · " + TextOf(item, "reportId"));
                        continue;
                    }
                    records.AppendLine((host ? ObservationSource(item) :
                        T("Agent self-report", "Agent自报")) + " · " +
                        State(TextOf(item, "state")) + " · " +
                        (host && desktopMode ? HostTool(item) :
                        host && !string.IsNullOrWhiteSpace(Get(item, "toolName") as string)
                            ? TextOf(item, "toolName") : TextOf(item, "capabilityId")));
                    if (host && desktopMode)
                    {
                        if (TextOf(item, "source") == "host-hook")
                        {
                            string hooked = OptionalText(item, "event");
                            if (hooked == "PreToolUse" || hooked == "PostToolUse") records.AppendLine(hooked);
                            records.AppendLine(T("Hook time is emission time, not execution start/end; coverage may be incomplete.",
                                "Hook 时间为发出时间，并非执行起止时间；覆盖可能不完整。"));
                        }
                        records.AppendLine(T("Scope: ", "范围：") + SourceScope(item) +
                            T(" · Turn: ", " · 轮次：") + TextOf(item, "turnId"));
                        records.AppendLine(T("Source start: ", "源开始：") + TextOf(item, "startedAt") +
                            T(" · Source end: ", " · 源结束：") + TextOf(item, "completedAt"));
                    }
                    records.AppendLine(T("Reason: ", "原因：") + Reason(TextOf(item, "reason")));
                    records.AppendLine(T("Received at: ", "接收时间：") + TextOf(item, "receivedAt") +
                        T(" · Source time: ", " · 源时间：") +
                        (host ? TextOf(item, "at") : T("Unknown", "未知")) +
                        T(" · Self-reported record time: ", " · 自报记录时间：") + TextOf(item, "recordedAt"));
                    records.AppendLine(T("Selection: ", "选择：") + TextOf(item, "selectionId") +
                        T(" · Call: ", " · 调用：") + TextOf(item, "callId") +
                        T(" · Reference: ", " · 引用：") + TextOf(item, "evidenceCallId"));
                    records.AppendLine(T("Source duration: ", "源持续时间：") +
                        (Get(item, "durationMs") == null ? T("Unknown", "未知") :
                        Convert.ToString(Get(item, "durationMs"), CultureInfo.InvariantCulture) + " ms") +
                        T(" · Quality: ", " · 质量：") + Quality(TextOf(item, "quality")) +
                        T(" · Matches selection: ", " · 一致：") +
                        Convert.ToString(Get(item, "matchesSelection"), CultureInfo.InvariantCulture));
                }
            }
            bool latestIsHook = !summaryHidden && TextOf(hostCurrent, "source") == "host-hook";
            bool hookWarningInStatus = latestIsHook || (hook != null && (summaryHidden || hostCurrent == null));
            if (desktopMode && (visibleHook || hook != null) && !hookWarningInStatus)
                hookStatus.Text = HookSource() + (hookStatus.Text.Length == 0 ? "" : "\r\n" + hookStatus.Text);
            // History arrives in receive order. Order dated entries by their
            // own source/report times, retaining reverse input order for ties.
            nextTimeline.Reverse();
            var ordered = System.Linq.Enumerable.OrderByDescending(nextTimeline, item => item.Time);
            var updated = new List<TimelineEntry>(ordered);
            bool changed = updated.Count != timelineEntries.Count;
            for (int i = 0; !changed && i < updated.Count; i++)
            {
                TimelineEntry old = timelineEntries[i], item = updated[i];
                changed = item.Time != old.Time || item.Action != old.Action || item.Event != old.Event ||
                    item.CallId != old.CallId || item.Tool != old.Tool;
            }
            if (changed)
            {
                timelineEntries.Clear();
                timelineEntries.AddRange(updated);
                timelineWidth = 0;
            }
            string renderedHistory = records.ToString();
            PreserveText(history, renderedHistory);
            LayoutSummary();
        }
        catch { /* Ignore malformed snapshots without displaying their contents. */ }
    }

    private void UpdateElapsed()
    {
        if (summaryHidden)
        {
            elapsed.Text = "";
            return;
        }
        if (desktopMode)
        {
            elapsed.Text = T("Source duration: ", "源持续时间：") + SourceDuration(hostCurrent);
            return;
        }
        DateTimeOffset start;
        DateTimeOffset end;
        if (!DateTimeOffset.TryParse(TextOf(current, "startedAt"), CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out start))
        {
            elapsed.Text = T("Self-reported elapsed (including waits): Unknown", "自报经过（含等待）：未知");
            return;
        }
        if (!DateTimeOffset.TryParse(TextOf(current, "endedAt"), CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out end)) end = DateTimeOffset.UtcNow;
        double seconds = Math.Max(0, (end - start).TotalSeconds);
        elapsed.Text = T("Self-reported elapsed (including waits): ", "自报经过（含等待）：") +
            Math.Floor(seconds).ToString(CultureInfo.InvariantCulture) + T(" seconds", " 秒");
    }
}
