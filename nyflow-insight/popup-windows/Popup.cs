// Scan result popup, bottom right of the screen. Compiled on the PC by install-popup.ps1 (C# 5, .NET Framework 4).
// Reads <server>/api/notify once a second. That feed has no HN, name or prescription number.
//
// Where it reads from, first match wins:
//   1. command line:  NYFlowPopup.exe --server http://<central IP>:8080 --room pharmacy     (or just a port number: 127.0.0.1)
//   2. popup.ini next to the exe:  SERVER=http://<central IP>:8080   and   ROOM=pharmacy
//   3. default: http://127.0.0.1:8080 (the beta receiver on this PC)
// Understands both feeds: beta {status,saved} and NYFlow central {color,sound}.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Media;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        if (args.Length == 2 && args[0] == "--render") { PopupForm.RenderAll(args[1]); return; }
        Target target;
        try { target = Target.Load(args, Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "popup.ini")); }
        catch (ArgumentException e) { MessageBox.Show(e.Message, "NYFlow popup", MessageBoxButtons.OK, MessageBoxIcon.Error); return; }
        bool first;
        // The beta popup on this PC keeps its own name, so the two never block each other
        using (new Mutex(true, target.IsThisPc ? "Local\\HiwinScanPopup" : "Local\\NYFlowPopup", out first))
        {
            if (!first) return;
            var form = new PopupForm(target);
            form.Begin();
            Application.Run();
        }
    }
}

class Target
{
    public string Server = "http://127.0.0.1:8080", Room = "";
    public bool IsThisPc { get { return new Uri(Server).IsLoopback; } }
    public string Url(int since) { return Server + "/api/notify?since=" + since + (Room == "" ? "" : "&room=" + Room); }

    public static Target Load(string[] args, string iniFile)
    {
        var t = new Target();
        if (File.Exists(iniFile))
            foreach (var raw in File.ReadAllLines(iniFile))
            {
                var line = raw.Trim();
                int i = line.IndexOf('=');
                if (line.StartsWith("#") || i < 0) continue;
                t.Set(line.Substring(0, i).Trim(), line.Substring(i + 1).Trim());
            }
        int port;
        if (args.Length == 1 && int.TryParse(args[0], out port)) { t.Set("SERVER", "http://127.0.0.1:" + port); t.Room = ""; return t; }
        for (int i = 0; i < args.Length; i += 2)
        {
            if (!args[i].StartsWith("--") || i + 1 >= args.Length) throw new ArgumentException("Use: --server http://IP:8080 --room pharmacy");
            t.Set(args[i].Substring(2), args[i + 1]);
        }
        return t;
    }

    void Set(string key, string value)
    {
        if (key.Equals("server", StringComparison.OrdinalIgnoreCase))
        {
            Uri u;
            if (value == "") return;
            if (!Uri.TryCreate(value, UriKind.Absolute, out u) || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.PathAndQuery != "/" || u.UserInfo != "" || u.Fragment != "")
                throw new ArgumentException("SERVER must look like http://IP:8080");
            Server = u.GetLeftPart(UriPartial.Authority);
        }
        else if (key.Equals("room", StringComparison.OrdinalIgnoreCase))
        {
            value = value.ToLowerInvariant();
            if (value != "" && value != "pharmacy" && value != "er") throw new ArgumentException("ROOM must be pharmacy or er");
            Room = value;
        }
        else throw new ArgumentException("Unknown setting: " + key);
    }
}

class Notice
{
    public string Status, Title, Detail;
    public Color Color;
}

class Poll
{
    public bool Ok;
    public string BootId;
    public int LastId;
    public bool CountRx = true;
    public bool Er;
    public List<KeyValuePair<string, int>> Events = new List<KeyValuePair<string, int>>();
}

class PopupForm : Form
{
    const int OfflineAfterSec = 90;
    static readonly Color Green = Color.FromArgb(15, 122, 80), Amber = Color.FromArgb(176, 88, 0), Red = Color.FromArgb(180, 35, 35);

    readonly Target target;
    readonly Queue<Notice> queue = new Queue<Notice>();
    readonly System.Windows.Forms.Timer pollTimer = new System.Windows.Forms.Timer { Interval = 1000 };
    readonly System.Windows.Forms.Timer showTimer = new System.Windows.Forms.Timer { Interval = 250 };
    readonly float scale;
    SoundPlayer player;
    Notice current;
    DateTime shownAt;
    DateTime lastOk = DateTime.UtcNow;
    bool offlineShown, busy, er;
    string bootId;
    int lastId;

    public PopupForm(Target target)
    {
        this.target = target;
        using (var g = Graphics.FromHwnd(IntPtr.Zero)) scale = g.DpiX / 96f;
        Text = "HiwinScanPopup";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        Size = new Size(S(400), S(112));
        Click += delegate { Next(); };
        pollTimer.Tick += delegate { StartPoll(); };
        showTimer.Tick += delegate { Tick(); };
    }

    int S(float v) { return (int)Math.Round(v * scale); }

    // Never takes the keyboard away from the program the staff are typing in
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= 0x08000000 | 0x00000008 | 0x00000080; // NOACTIVATE | TOPMOST | TOOLWINDOW
            return cp;
        }
    }

    public void Begin() { CreateHandle(); pollTimer.Start(); }

    static Notice Make(string status, int rx, int people, bool er)
    {
        var n = new Notice { Status = status, Color = Amber };
        switch (er && status == "saved" ? "er_saved" : status)
        {
            case "er_saved": // emergency room: the scan is the time triage was completed
                n.Status = "er_saved"; n.Color = Green; n.Title = "คัดกรองเสร็จแล้ว";
                n.Detail = (people > 1 ? "ผู้ป่วย " + people + " คน  " : "") + "บันทึกเวลาแล้ว";
                break;
            case "saved":
                n.Color = Green; n.Title = "สแกนจ่ายยาแล้ว";
                n.Detail = (people > 1 ? "ผู้ป่วย " + people + " คน  " : "") + (rx > 0 ? "ใบสั่งยา " + rx + " ใบ" : "บันทึกเวลาแล้ว");
                break;
            case "already_dispensed": n.Title = "สแกนซ้ำ"; n.Detail = "รายการนี้บันทึกไว้แล้ว"; break;
            case "no_rx_today": n.Title = "ไม่พบใบสั่งยาวันนี้"; n.Detail = "ยังไม่ได้บันทึก ตรวจสอบใน HI"; break;
            case "rx_not_ready": n.Title = "ใบสั่งยายังไม่เข้าห้องยา"; n.Detail = "ยังไม่ได้บันทึก สแกนใหม่ภายหลัง"; break;
            case "invalid_hn": n.Title = "QR ไม่ถูกต้อง"; n.Detail = "ยังไม่ได้บันทึก ลองสแกนใหม่"; break;
            case "key_rejected": n.Color = Red; n.Title = "รหัสกล่องสแกนไม่ตรง"; n.Detail = "ยังไม่ได้บันทึก กรุณาแจ้ง IT"; break;
            case "offline": n.Color = Red; n.Title = "ตัวรับสแกนไม่ทำงาน"; n.Detail = "กรุณาแจ้ง IT"; break;
            default: n.Status = "error"; n.Color = Red; n.Title = "บันทึกไม่ได้"; n.Detail = "กล่องจะเก็บไว้และส่งใหม่เอง"; break;
        }
        return n;
    }

    void StartPoll()
    {
        if (busy) return;
        busy = true;
        int since = lastId;
        ThreadPool.QueueUserWorkItem(delegate
        {
            var r = Fetch(target, since);
            try { BeginInvoke((MethodInvoker)delegate { busy = false; OnResult(r); }); } catch (InvalidOperationException) { }
        });
    }

    public static Poll Fetch(Target target, int since)
    {
        var r = new Poll();
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(target.Url(since));
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            req.Timeout = 4000;
            req.ReadWriteTimeout = 4000;
            using (var res = req.GetResponse())
            using (var sr = new StreamReader(res.GetResponseStream()))
            {
                var o = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(sr.ReadToEnd());
                r.BootId = (string)o["boot_id"];
                r.LastId = Convert.ToInt32(o["last_id"]);
                if (o.ContainsKey("count_rx")) r.CountRx = (bool)o["count_rx"]; // beta saves the time only
                if (o.ContainsKey("room")) r.Er = (string)o["room"] == "er";
                foreach (Dictionary<string, object> e in (object[])o["events"])
                {
                    if (e.ContainsKey("status")) { r.Events.Add(new KeyValuePair<string, int>((string)e["status"], Convert.ToInt32(e["saved"]))); continue; }
                    var sound = (string)e["sound"]; // central feed: no counts, only which message to show
                    r.Events.Add(new KeyValuePair<string, int>(sound == "er_saved" ? "saved" : sound, 0));
                }
                r.Ok = true;
            }
        }
        catch (Exception) { r.Ok = false; }
        return r;
    }

    void OnResult(Poll r)
    {
        if (!r.Ok)
        {
            if (!offlineShown && (DateTime.UtcNow - lastOk).TotalSeconds > OfflineAfterSec) { offlineShown = true; Add(Make("offline", 0, 0, er)); }
            return;
        }
        lastOk = DateTime.UtcNow;
        offlineShown = false;
        er = r.Er;
        if (r.BootId != bootId)
        {
            // First contact: skip old results. After the receiver restarts its numbering starts again, so read again from 0.
            bool first = bootId == null;
            bootId = r.BootId;
            lastId = first ? r.LastId : 0;
            return;
        }
        lastId = r.LastId;
        int rx = 0, people = 0;
        foreach (var e in r.Events)
        {
            if (e.Key == "saved") { rx += r.CountRx ? e.Value : 0; people++; }
            else Add(Make(e.Key, 0, 0, er));
        }
        if (people > 0) Add(Make("saved", rx, people, er));
    }

    void Add(Notice n)
    {
        if (queue.Count >= 10) queue.Dequeue();
        queue.Enqueue(n);
        if (current == null) Next();
    }

    void Tick()
    {
        double s = (DateTime.UtcNow - shownAt).TotalSeconds;
        if (s >= (queue.Count > 0 ? 3.5 : current.Color == Green ? 6 : 10)) Next();
    }

    void Next()
    {
        if (queue.Count == 0) { current = null; showTimer.Stop(); Hide(); return; }
        current = queue.Dequeue();
        shownAt = DateTime.UtcNow;
        var area = Screen.PrimaryScreen.WorkingArea;
        Location = new Point(area.Right - Width - S(16), area.Bottom - Height - S(16));
        Invalidate();
        if (!Visible) Show();
        showTimer.Start();
        Speak(current);
    }

    void Speak(Notice n)
    {
        string wav = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "sounds", n.Status + ".wav");
        try
        {
            if (player != null) { player.Stop(); player.Dispose(); player = null; }
            if (File.Exists(wav)) { player = new SoundPlayer(wav); player.Play(); return; }
        }
        catch (Exception) { }
        (n.Color == Green ? SystemSounds.Asterisk : SystemSounds.Exclamation).Play();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        if (current == null) return;
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        g.Clear(current.Color);
        float cx = S(52), cy = Height / 2f, rad = S(28);
        using (var white = new SolidBrush(Color.White)) g.FillEllipse(white, cx - rad, cy - rad, rad * 2, rad * 2);
        using (var pen = new Pen(current.Color, S(6)) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
        {
            if (current.Color == Green)
                g.DrawLines(pen, new[] { new PointF(cx - S(13), cy + S(1)), new PointF(cx - S(4), cy + S(10)), new PointF(cx + S(13), cy - S(9)) });
            else
            {
                g.DrawLine(pen, cx, cy - S(14), cx, cy + S(3));
                using (var dot = new SolidBrush(current.Color)) g.FillEllipse(dot, cx - S(4), cy + S(10), S(8), S(8));
            }
        }
        using (var big = new Font("Leelawadee UI", S(25), FontStyle.Bold, GraphicsUnit.Pixel))
        using (var small = new Font("Leelawadee UI", S(18), FontStyle.Regular, GraphicsUnit.Pixel))
        {
            var flags = TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.Left;
            TextRenderer.DrawText(g, current.Title, big, new Point(S(98), S(18)), Color.White, flags);
            TextRenderer.DrawText(g, current.Detail, small, new Point(S(98), S(62)), Color.White, flags);
        }
    }

    // Test aid: saves every popup as a picture without showing a window
    public static void RenderAll(string dir)
    {
        foreach (var s in new[] { "saved", "er_saved", "already_dispensed", "no_rx_today", "rx_not_ready", "invalid_hn", "error", "key_rejected", "offline" })
            using (var f = new PopupForm(new Target()))
            using (var b = new Bitmap(f.Width, f.Height))
            {
                f.current = Make(s, 2, 1, false);
                using (var g = Graphics.FromImage(b)) f.OnPaint(new PaintEventArgs(g, new Rectangle(0, 0, b.Width, b.Height)));
                b.Save(Path.Combine(dir, s + ".png"));
            }
    }
}
