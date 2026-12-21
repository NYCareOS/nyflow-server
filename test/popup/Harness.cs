using System; using System.IO; using System.Linq;
static class Harness
{
    static int n;
    static void Eq(string a, string b) { if (a != b) { Console.WriteLine("FAIL got [" + a + "] want [" + b + "]"); Environment.Exit(1); } n++; }
    static string Bad(params string[] a) { try { Target.Load(a, "none"); return "accepted"; } catch (ArgumentException) { return "refused"; } }
    static string Show(Target t) { var r = PopupForm.Fetch(t, 0); return !r.Ok ? "offline" : (r.Er ? "er" : "rx") + ":" + string.Join(",", r.Events.Select(e => e.Key + e.Value).ToArray()); }
    static void Main()
    {
        var none = new string[0]; var ini = Path.GetTempFileName();
        Eq(Target.Load(none, "none").Url(5), "http://127.0.0.1:8080/api/notify?since=5");
        Eq(Target.Load(new[] { "8090" }, "none").Url(0), "http://127.0.0.1:8090/api/notify?since=0");
        File.WriteAllText(ini, "# x\r\nSERVER = http://192.0.2.10:8080/\r\nROOM=ER\r\n", new System.Text.UTF8Encoding(true));
        Eq(Target.Load(none, ini).Url(0), "http://192.0.2.10:8080/api/notify?since=0&room=er");
        Eq(Target.Load(new[] { "--server", "http://192.0.2.11:9000", "--room", "pharmacy" }, ini).Url(0), "http://192.0.2.11:9000/api/notify?since=0&room=pharmacy");
        Eq(Target.Load(none, "none").IsThisPc + "/" + Target.Load(none, ini).IsThisPc, "True/False");
        foreach (var s in new[] { "192.0.2.1", "ftp://192.0.2.1", "http://u:p@192.0.2.1", "http://192.0.2.1/x", "file:///etc/passwd" }) Eq(Bad("--server", s), "refused");
        Eq(Bad("--room", "ward"), "refused"); Eq(Bad("--server"), "refused"); Eq(Bad("--x", "1"), "refused");
        Eq(Show(Target.Load(new[] { "--room", "pharmacy" }, "none")), "rx:saved0,already_dispensed0,invalid_hn0,key_rejected0");
        Eq(Show(Target.Load(new[] { "--room", "er" }, "none")), "er:saved0");
        Eq(Show(Target.Load(new[] { "8081" }, "none")), "rx:saved3,no_rx_today0"); // beta feed
        Eq(Show(Target.Load(new[] { "8082" }, "none")), "offline"); // 403
        Eq(Show(Target.Load(new[] { "8083" }, "none")), "offline"); // redirect not followed
        Eq(Show(Target.Load(new[] { "8099" }, "none")), "offline");
        Console.WriteLine("popup PASS " + n);
    }
}
