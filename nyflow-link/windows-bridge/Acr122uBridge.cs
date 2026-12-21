using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Net;
using System.Drawing;
using System.Diagnostics;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;

class Config {
    public string Url, Station, Token, Match;
    public bool Sound, Popup;
    public string Page(bool er) { return Url+(er?"/triage":"/")+"?ws="+Uri.EscapeDataString(Station); }
    public static Config Parse(string[] lines) {
        var d = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        d["READER_MATCH"]="ACR122"; d["SOUND"]="1"; d["POPUP"]="1";
        foreach(string raw in lines) {
            string s=raw.Trim();
            if(s=="" || s.StartsWith("#") || s.StartsWith(";")) continue;
            int i=s.IndexOf('=');
            if(i<1) throw new FormatException();
            d[s.Substring(0,i).Trim()]=s.Substring(i+1).Trim();
        }
        var c=new Config { Station=d["WORKSTATION_ID"], Token=d["BRIDGE_TOKEN"],
            Popup=d["POPUP"]=="1", Match=d["READER_MATCH"], Sound=d["SOUND"]=="1" };
        Uri u=new Uri(d["SERVER_URL"],UriKind.Absolute);
        if((u.Scheme!="https" && u.Scheme!="http") || u.UserInfo!="" || u.PathAndQuery!="/" || u.Fragment!="" ||
           !Regex.IsMatch(c.Station,@"^[A-Za-z0-9_.-]{1,64}$") || !Regex.IsMatch(c.Token,@"^[!-~]+$") ||
           (!c.Popup && d["POPUP"]!="0") || c.Match.Length==0 || (!c.Sound && d["SOUND"]!="0")) throw new FormatException();
        c.Url=u.GetLeftPart(UriPartial.Authority);
        return c;
    }
}
class Reader {
    [StructLayout(LayoutKind.Sequential)] struct PCI { public uint protocol, length; }
    const string Lib="winscard.dll";
    [DllImport(Lib)] static extern int SCardEstablishContext(uint scope,IntPtr a,IntPtr b,out IntPtr ctx);
    [DllImport(Lib)] static extern int SCardReleaseContext(IntPtr ctx);
    [DllImport(Lib,ExactSpelling=true)] static extern int SCardListReadersW(IntPtr ctx,IntPtr group,IntPtr list,ref uint size);
    [DllImport(Lib,ExactSpelling=true,CharSet=CharSet.Unicode)] static extern int SCardConnectW(IntPtr ctx,string name,uint share,uint protocols,out IntPtr card,out uint protocol);
    [DllImport(Lib)] static extern int SCardTransmit(IntPtr card,ref PCI pci,byte[] send,uint count,IntPtr unused,[Out] byte[] recv,ref uint size);
    [DllImport(Lib)] static extern int SCardDisconnect(IntPtr card,uint disposition);
    public static string Pick(string[] names,string match) {
        string result=null;
        if(String.IsNullOrWhiteSpace(match)) return null;
        foreach(string n in names) {
            string key=n.ToUpperInvariant();
            if(key.Contains("CDG") || !key.Contains("ACR122") || !key.Contains(match.ToUpperInvariant())) continue;
            if(result!=null) return null; // require a unique device
            result=n;
        }
        return result;
    }
    // null: unavailable or uncertain, empty: confirmed removal
    public static string Poll(string match,out string name) {
        name=null;
        IntPtr ctx, card;
        if(SCardEstablishContext(2,IntPtr.Zero,IntPtr.Zero,out ctx)!=0) return null;
        try {
            uint len=0,protocol;
            if(SCardListReadersW(ctx,IntPtr.Zero,IntPtr.Zero,ref len)!=0 || len<2) return null;
            IntPtr ptr=Marshal.AllocHGlobal(checked((int)len*2));
            try {
                if(SCardListReadersW(ctx,IntPtr.Zero,ptr,ref len)!=0) return null;
                name=Pick(Marshal.PtrToStringUni(ptr,(int)len).Split((char)0),match);
            } finally { Marshal.FreeHGlobal(ptr); }
            if(name==null) return null;
            int rc=SCardConnectW(ctx,name,2,3,out card,out protocol);
            if(rc==unchecked((int)0x80100009) || rc==unchecked((int)0x80100017) || rc==unchecked((int)0x8010002E) ||
               rc==unchecked((int)0x8010001D) || rc==unchecked((int)0x8010001E)) { name=null; return null; }
            if(rc==unchecked((int)0x8010000C) || rc==unchecked((int)0x80100069)) return "";
            if(rc!=0) return null;
            try {
                var pci=new PCI { protocol=protocol,length=8 };
                byte[] data=new byte[258]; uint n=(uint)data.Length;
                if(SCardTransmit(card,ref pci,new byte[]{255,202,0,0,0},5,IntPtr.Zero,data,ref n)!=0 ||
                   n<3 || n>data.Length || data[n-2]!=144 || data[n-1]!=0) return null;
                return BitConverter.ToString(data,0,(int)n-2).Replace("-","");
            } finally { SCardDisconnect(card,0); }
        } finally { SCardReleaseContext(ctx); }
    }
}
class Gate {
    string held;
    public bool NewTap(string uid) {
        if(uid==null || held==uid) return false;
        held=uid;
        return uid!="";
    }
}
class Visit {
    public string hn {get;set;}
    public string vn {get;set;}
    public string display_name {get;set;}
    public string service_point {get;set;}
    public bool already_bound {get;set;}
    public bool Available(string number) {
        return !already_bound && hn==number && !String.IsNullOrWhiteSpace(vn);
    }
}
class Encounter {
    public string id {get;set;}
    public string current_acuity {get;set;}
    public string registration_status {get;set;}
}
class Reply {
    public bool ok {get;set;}
    public string session_id {get;set;}
    public string workstation_id {get;set;}
    public string state {get;set;}
    public string card_label {get;set;}
    public Encounter encounter {get;set;}
    public string expires_at {get;set;}
    public string hn {get;set;}
    public Visit[] visits {get;set;}
    public int count {get;set;}
    public bool multiple {get;set;}
    public string outcome {get;set;}
    public string his_vn {get;set;}
    public string encounter_id {get;set;}
    public bool Ready(Config c) {
        return ok && state=="CARD_DETECTED" && workstation_id==c.Station && !String.IsNullOrEmpty(session_id)
            && encounter!=null && !String.IsNullOrEmpty(encounter.id)
            && (encounter.registration_status=="temporary" || encounter.registration_status=="pending_vn");
    }
    public Visit Single(string number) {
        return ok && hn==number && !multiple && count==1 && visits!=null && visits.Length==1
            && visits[0]!=null && visits[0].Available(number)?visits[0]:null;
    }
    public bool Bound(Reply tap,Visit v) {
        return ok && (outcome=="BOUND" || outcome=="ALREADY_BOUND") &&
            his_vn==v.vn && encounter_id==tap.encounter.id;
    }
}
class Mini : Form {
    readonly Config cfg;
    Reply tap;
    Visit selected;
    readonly TextBox input=new TextBox();
    readonly Label title=new Label(), hint=new Label();
    readonly Panel choices=new Panel();
    readonly Button confirm=new Button(), cancel=new Button();
    readonly System.Windows.Forms.Timer expiry=new System.Windows.Forms.Timer();
    bool busy,finished;
    int version;

    public Mini(Config c,Reply session) {
        cfg=c; tap=session;
        Text="NYFlow ห้องบัตร"; TopMost=true; ShowInTaskbar=false;
        FormBorderStyle=FormBorderStyle.FixedDialog; MaximizeBox=false; MinimizeBox=false;
        StartPosition=FormStartPosition.Manual; AutoScaleMode=AutoScaleMode.None;
        Font=new Font("Tahoma",15,FontStyle.Regular,GraphicsUnit.Pixel);
        BackColor=Color.White;
        title.Text=(tap.card_label??"บัตร NFC")+" · "+(tap.encounter.current_acuity??"ยังไม่มี ESI");
        title.ForeColor=Color.DarkSlateBlue; title.AutoEllipsis=true;
        title.SetBounds(12,6,350,24);
        var label=new Label {Text="HN"}; label.SetBounds(12,37,38,24);
        input.SetBounds(50,33,320,30); input.TabIndex=0;
        input.KeyDown+=delegate(object sender,KeyEventArgs e) {
            if(e.KeyCode==Keys.Enter) { e.SuppressKeyPress=true; Lookup(); }
        };
        input.TextChanged+=delegate { if(!busy && !finished) ResetChoices(); };
        choices.AutoScroll=true;
        hint.Text="พิมพ์หรือสแกน HN แล้วกด Enter";
        confirm.Text="ยืนยันผูก VN (Enter)"; confirm.Enabled=false;
        confirm.Click+=delegate { Bind(); };
        cancel.Text="ปิด (Esc)"; cancel.Click+=delegate { Close(); }; CancelButton=cancel;
        Controls.AddRange(new Control[]{title,label,input,choices,hint,confirm,cancel});
        LayoutBox(1);
        Shown+=delegate { Activate(); input.Focus(); };
        expiry.Interval=120000; expiry.Tick+=delegate { Close(); }; expiry.Start();
    }
    void LayoutBox(int rows) {
        int h=rows>1?128:66;
        ClientSize=new Size(382,166+h);
        choices.SetBounds(10,64,362,h);
        hint.SetBounds(12,67+h,360,48);
        confirm.SetBounds(10,116+h,237,40); cancel.SetBounds(254,116+h,116,40);
        var area=Screen.PrimaryScreen.WorkingArea;
        Location=new Point(area.Right-Width-8,area.Bottom-Height-8);
    }
    void ResetChoices() {
        selected=null; confirm.Enabled=false; AcceptButton=null;
        while(choices.Controls.Count>0) choices.Controls[0].Dispose();
        LayoutBox(1); hint.ForeColor=Color.DarkSlateGray; hint.Text="กด Enter เพื่อค้นหา";
    }
    protected override void OnFormClosed(FormClosedEventArgs e) {
        version++; finished=true; expiry.Dispose();
        ResetChoices(); input.Clear(); input.ClearUndo(); title.Text=hint.Text=""; tap=null;
        base.OnFormClosed(e);
    }
    void Error(string text) {
        ResetChoices(); hint.ForeColor=Color.Firebrick; hint.Text=text;
        input.Focus(); input.SelectAll();
    }
    async void Lookup() {
        if(busy || finished) return;
        ResetChoices();
        string number=Api.Hn(input.Text);
        if(number=="") { Error("ตรวจ HN อีกครั้ง ต้องเป็นตัวเลข 1–12 หลัก"); return; }
        int request=++version;
        busy=true; input.Text=number; input.ReadOnly=true; hint.Text="กำลังค้นหา…";
        var r=await System.Threading.Tasks.Task.Run(()=>Api.Lookup(cfg,number));
        if(IsDisposed || version!=request) return;
        busy=false; input.ReadOnly=false;
        if(r==null || !r.ok || r.hn!=number || r.visits==null || r.count!=r.visits.Length) {
            Error("ค้นหาไม่ได้ ตรวจการเชื่อมต่อและ HN"); return;
        }
        if(r.count==0) { Error("ไม่พบ Visit วันนี้ ตรวจ HN หรือใช้เว็บห้องบัตร"); return; }
        LayoutBox(r.count);
        hint.Text="เลือก Visit เอง แล้วตรวจชื่อและ HN ก่อนยืนยัน";
        Visit single=r.Single(number);
        int y=0;
        foreach(Visit v in r.visits) {
            if(v==null || v.hn!=number) { Error("ข้อมูลไม่ตรงกับ HN กรุณาค้นใหม่"); return; }
            var row=new RadioButton {AutoCheck=false,TabStop=false,Enabled=v.Available(number),
                Text="VN "+v.vn+" · "+v.service_point+(v.already_bound?" (ผูกแล้ว)":"")+"\r\n"+v.display_name,
                UseMnemonic=false,AutoEllipsis=true,Appearance=Appearance.Button,TextAlign=ContentAlignment.MiddleLeft};
            row.SetBounds(0,y,338,60); y+=63;
            Visit item=v;
            row.Click+=delegate { if(!busy && !finished) {
                foreach(RadioButton other in choices.Controls) other.Checked=other==row;
                selected=item; confirm.Enabled=true; hint.Text="กด Enter เพื่อยืนยันว่าตรวจชื่อและ HN ตรงกันแล้ว";
                confirm.Focus();
            }};
            choices.Controls.Add(row);
            if(single==v) { row.Checked=true; selected=v; }
        }
        if(selected!=null) {
            hint.Text="กด Enter เพื่อยืนยันว่าตรวจชื่อและ HN ตรงกันแล้ว";
            confirm.Enabled=true; confirm.Focus();
        } else if(r.count==1) hint.Text="รายการนี้ผูกแล้วหรือไม่พร้อม กรุณาตรวจสอบ";
    }
    async void Bind() {
        if(busy || finished || selected==null || !selected.Available(input.Text)) return;
        int request=++version; Visit v=selected; Reply session=tap;
        busy=true; input.ReadOnly=true; choices.Enabled=confirm.Enabled=false; hint.Text="กำลังผูก VN…";
        var r=await System.Threading.Tasks.Task.Run(()=>Api.Bind(cfg,session,v));
        if(IsDisposed || version!=request) return;
        finished=true; ResetChoices(); input.Clear(); input.ClearUndo();
        if(r==null || !r.Bound(session,v)) {
            hint.ForeColor=Color.Firebrick;
            hint.Text=r==null?"ยังยืนยันผลไม่ได้ ตรวจสถานะก่อนแตะบัตรใหม่":
                r.outcome=="SESSION_EXPIRED"?"หมดเวลา กรุณาแตะบัตรใหม่":"ผูกไม่ได้ ตรวจสถานะที่เว็บห้องบัตร";
            return;
        }
        hint.ForeColor=Color.DarkGreen; hint.Text="ผูกสำเร็จ";
        if(cfg.Sound) System.Media.SystemSounds.Asterisk.Play();
        expiry.Stop(); expiry.Interval=1200; expiry.Start();
    }
}

class Api {
    public static string Hn(string raw) {
        const string keys="ๅ/-ภถุึคตจ+๑๒๓๔ู฿๕๖๗";
        var digits=new StringBuilder();
        foreach(char ch in raw.Trim()) {
            int i=keys.IndexOf(ch);
            if(i>=0) digits.Append("1234567890"[i%10]);
            else if(ch>='0' && ch<='9') digits.Append(ch);
            else return "";
        }
        return digits.Length<=12?digits.ToString():"";
    }
    public static Reply Lookup(Config c,string number) {
        Reply r;
        Post(c,"/api/lookup",new {hn=number},out r);
        return r;
    }
    public static Reply Bind(Config c,Reply tap,Visit visit) {
        Reply r;
        Post(c,"/api/bind",new {session_id=tap.session_id, workstation_id=c.Station, hn=visit.hn,
            vn=visit.vn, identity_verified=true, allow_pending_vn=false,
            idempotency_key=tap.session_id+"-"+visit.vn},out r);
        return r;
    }
    public enum Result { Ok, Offline, Error }
    public static Result Retry(Func<Result> send,Action<int> sleep) {
        for(int i=0;;i++) {
            Result r=send();
            if(r!=Result.Offline || i==2) return r;
            sleep(400<<i);
        }
    }
    public static Result Send(Config c,string name,string uid) {
        Reply ignored;
        return Send(c,name,uid,out ignored);
    }
    public static Result Send(Config c,string name,string uid,out Reply reply) {
        var d=new Dictionary<string,string>{{"workstation_id",c.Station},{"reader",name}};
        if(uid!=null) d["card_uid"]=uid;
        return Post(c,uid==null?"/api/bridge/heartbeat":"/api/tap",d,out reply);
    }
    static Result Post(Config c,string route,object data,out Reply reply) {
        reply=null;
        try {
            var json=new JavaScriptSerializer();
            byte[] body=Encoding.UTF8.GetBytes(json.Serialize(data));
            var req=(HttpWebRequest)WebRequest.Create(c.Url+route);
            req.Method="POST"; req.ContentType="application/json"; req.Proxy=null;
            req.AllowAutoRedirect=false; req.Timeout=2500; req.ReadWriteTimeout=2500;
            req.Headers["X-Bridge-Token"]=c.Token; req.ContentLength=body.Length;
            using(var s=req.GetRequestStream()) s.Write(body,0,body.Length);
            using(var res=(HttpWebResponse)req.GetResponse())
            using(var sr=new StreamReader(res.GetResponseStream())) {
                if(res.StatusCode!=HttpStatusCode.OK) return Result.Error;
                reply=json.Deserialize<Reply>(sr.ReadToEnd());
                return reply!=null && reply.ok?Result.Ok:Result.Error;
            }
        } catch(WebException e) {
            using(var res=e.Response as HttpWebResponse) {
                if(res!=null) return (int)res.StatusCode>=500?Result.Offline:Result.Error;
                return e.Status==WebExceptionStatus.TrustFailure || e.Status==WebExceptionStatus.SecureChannelFailure ? Result.Error:Result.Offline;
            }
        } catch(IOException) { return Result.Offline; }
        catch(Exception) { return Result.Error; }
    }
}
class Journal {
    public enum Event { Loaded, InvalidConfig, Ready, Waiting, Fault, Sent, Failed }
    public static string Folder=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"logs");
    public static void Write(Event evt) {
        // Only fixed event codes. Never accept messages, payloads or exception text.
        lock(typeof(Journal)) try {
            Directory.CreateDirectory(Folder);
            string f=Path.Combine(Folder,"bridge.log");
            if(File.Exists(f) && new FileInfo(f).Length>=524288) {
                File.Copy(f,f+".1",true); File.WriteAllText(f,"");
            }
            File.AppendAllText(f,DateTime.Now.ToString("s")+" "+evt+Environment.NewLine);
        } catch(Exception) {}
    }
}
class Bridge : ApplicationContext {
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);
    static Icon Dot(Color color) {
        using(var b=new Bitmap(32,32))
        using(var g=Graphics.FromImage(b))
        using(var brush=new SolidBrush(color)) {
            g.FillEllipse(brush,1,1,29,29); g.DrawEllipse(Pens.Black,1,1,29,29);
            IntPtr h=b.GetHicon();
            try { using(var ico=Icon.FromHandle(h)) return (Icon)ico.Clone(); }
            finally { DestroyIcon(h); }
        }
    }
    readonly Icon[] dots={Dot(Color.LimeGreen),Dot(Color.Gold),Dot(Color.Red)};
    readonly NotifyIcon icon=new NotifyIcon();
    readonly ToolStripMenuItem status=new ToolStripMenuItem();
    readonly System.Windows.Forms.Timer ui=new System.Windows.Forms.Timer();
    volatile Config config;
    volatile string reader;
    volatile bool readError,closing;
    volatile Api.Result server=Api.Result.Offline, lastTap=Api.Result.Ok;
    int previous=-1;
    readonly Control dispatcher=new Control();
    readonly ToolStripMenuItem mode=new ToolStripMenuItem("โหมด Popup ห้องบัตร (เด้งเมื่อแตะบัตร)") {CheckOnClick=true};
    Mini window;
    int generation;
    void Dismiss() {
        if(window!=null && !window.IsDisposed) window.Close();
        window=null;
    }
    void Reload() {
        Interlocked.Increment(ref generation);
        Dismiss();
        try {
            Config c=Config.Parse(File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"bridge.ini")));
            server=Api.Result.Offline; lastTap=Api.Result.Ok; config=c;
            Journal.Write(Journal.Event.Loaded);
        } catch(Exception) { config=null; Journal.Write(Journal.Event.InvalidConfig); }
        mode.Checked=config!=null && config.Popup;
        Refresh();
    }
    void Refresh() {
        int i=config==null || readError || server==Api.Result.Error || lastTap==Api.Result.Error ? 2 :
              reader==null || server!=Api.Result.Ok || lastTap!=Api.Result.Ok ? 1:0;
        status.Text=config==null?"ตรวจ bridge.ini": "เครื่องอ่าน "+(readError?"ผิดพลาด":reader==null?"รอเชื่อมต่อ":"พร้อม")+
            " | เซิร์ฟเวอร์ "+(server==Api.Result.Ok?"พร้อม":server==Api.Result.Error?"ปฏิเสธ":"รอเชื่อมต่อ")+
            (lastTap==Api.Result.Ok?"":" | ส่งบัตรไม่สำเร็จ");
        icon.Text=status.Text.Length>63?status.Text.Substring(0,63):status.Text;
        if(previous!=i) {
            previous=i; icon.Icon=dots[i];
            Journal.Write(i==0?Journal.Event.Ready:i==1?Journal.Event.Waiting:Journal.Event.Fault);
        }
    }
    void Open(string target) {
        try { Process.Start(new ProcessStartInfo(target){UseShellExecute=true}); }
        catch(Exception) { MessageBox.Show("เปิดไม่ได้ กรุณาตรวจสอบโปรแกรมเริ่มต้น"); }
    }
    static string FindBrowser() {
        string pf86=Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "";
        string pf=Environment.GetEnvironmentVariable("ProgramFiles") ?? "";
        string local=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string[] candidates={
            Path.Combine(pf86,@"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(pf,@"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(pf,@"Google\Chrome\Application\chrome.exe"),
            Path.Combine(pf86,@"Google\Chrome\Application\chrome.exe"),
            Path.Combine(local,@"Google\Chrome\Application\chrome.exe")
        };
        foreach(string p in candidates) if(!String.IsNullOrEmpty(p) && File.Exists(p)) return p;
        return null;
    }
    void Page(bool er) {
        Config c=config;
        if(c==null) { MessageBox.Show("ตรวจ bridge.ini แล้วโหลดตั้งค่าใหม่"); return; }
        string url=c.Page(er);
        string browser=FindBrowser();
        if(browser!=null) {
            string size=er?"980,760":"440,560";
            try {
                Process.Start(new ProcessStartInfo(browser,"--app=\""+url+"\" --window-size="+size){UseShellExecute=false});
                return;
            } catch(Exception) {}
        }
        Open(url);
    }
    void Heartbeats() {
        Config old=null; string device=null; DateTime next=DateTime.MinValue;
        while(!closing) {
            Config c=config; string name=readError?null:reader;
            if(c!=null && (old!=c || name!=device || DateTime.UtcNow>=next)) {
                old=c; device=name; next=DateTime.UtcNow.AddSeconds(10);
                var result=Api.Send(c,name,null);
                if(c==config) server=result;
            }
            Thread.Sleep(250);
        }
    }
    void Listen() {
        var gate=new Gate();
        while(!closing) {
            Config c=config;
            if(c!=null) try {
                string name;
                string uid=Reader.Poll(c.Match,out name);
                reader=name; readError=false;
                if(c==config && gate.NewTap(uid)) {
                    int ticket=Interlocked.Increment(ref generation);
                    dispatcher.BeginInvoke(new Action(Dismiss));
                    Reply tap=null;
                    var result=Api.Retry(delegate {
                        return closing || c!=config ? Api.Result.Error : Api.Send(c,name,uid,out tap);
                    },Thread.Sleep);
                    bool ok=result==Api.Result.Ok;
                    if(c==config) lastTap=result;
                    if(ok && tap!=null && tap.Ready(c)) dispatcher.BeginInvoke(new Action(delegate {
                        if(closing || config!=c || generation!=ticket || !mode.Checked) return;
                        window=new Mini(c,tap);
                        window.Show();
                    }));
                    Journal.Write(ok?Journal.Event.Sent:Journal.Event.Failed);
                    if(c.Sound) try {
                        if(ok) Console.Beep(1100,90);
                        else { Console.Beep(360,120); Console.Beep(280,150); }
                    } catch(Exception) {}
                }
            } catch(Exception) { readError=true; reader=null; }
            Thread.Sleep(reader==null?750:180);
        }
    }
    Bridge() {
        dispatcher.CreateControl();
        IntPtr _ = dispatcher.Handle;
        var m=new ContextMenuStrip();
        mode.CheckedChanged+=delegate { Interlocked.Increment(ref generation); Dismiss(); };
        m.Items.Add(mode);
        status.Enabled=false; m.Items.Add(status);
        m.Items.Add("เปิดหน้าคัดกรอง ER",null,delegate { Page(true); });
        m.Items.Add("เปิดหน้าห้องบัตร (เว็บ)",null,delegate { Page(false); });
        m.Items.Add("เปิดโฟลเดอร์ log",null,delegate { Open(Journal.Folder); });
        m.Items.Add("โหลดตั้งค่าใหม่",null,delegate { Reload(); });
        m.Items.Add("ออกจากโปรแกรม",null,delegate { ExitThread(); });
        icon.ContextMenuStrip=m; Reload(); icon.Visible=true;
        ui.Interval=400; ui.Tick+=delegate { Refresh(); }; ui.Start();
        new Thread(Listen){IsBackground=true}.Start();
        new Thread(Heartbeats){IsBackground=true}.Start();
    }
    protected override void ExitThreadCore() {
        closing=true; Dismiss(); dispatcher.Dispose(); ui.Dispose(); icon.Visible=false; icon.Dispose();
        foreach(var d in dots) d.Dispose();
        base.ExitThreadCore();
    }
    [STAThread] static int Main(string[] args) {
        if(args.Length==1 && args[0]=="--validate") {
            try { Config.Parse(File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"bridge.ini"))); return 0; }
            catch(Exception) { return 2; }
        }
        bool first;
        using(var mutex=new Mutex(true,@"Local\NYFlowAcr122uBridge",out first)) {
            if(!first) return 1;
            ServicePointManager.SecurityProtocol=(SecurityProtocolType)3072;
            Application.EnableVisualStyles(); Application.Run(new Bridge());
        }
        return 0;
    }
}
