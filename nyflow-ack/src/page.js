export const PAGE = `<!doctype html>
<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>รับทราบการแจ้งเตือน</title><link rel="stylesheet" href="/app.css"></head>
<body><main>
<p class="brand">NYFlow Notify</p>
<h1 id="title" tabindex="-1">กำลังเปิด</h1>
<p id="meta"></p>
<p id="status" role="status">รอสักครู่</p>
<button id="go" hidden></button>
<p id="note" class="note"></p>
</main><script src="https://static.line-scdn.net/liff/edge/2/sdk.js" referrerpolicy="no-referrer"></script><script src="/app.js"></script></body></html>`;

export const CSS = `:root{color-scheme:light dark;--bg:#f4f6f5;--card:#fff;--ink:#17211d;--soft:#55625c;--go:#0b6b4f;--goink:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#101614;--card:#1a2320;--ink:#eef4f1;--soft:#a9b8b1;--go:#5fd0a6;--goink:#0b1f18}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:18px/1.6 system-ui,"Noto Sans Thai",sans-serif}
main{max-width:30rem;margin:0 auto;padding:1.5rem 1.25rem;background:var(--card);min-height:100vh}
.brand{margin:0;color:var(--soft);font-size:.9rem}h1{margin:.25rem 0;font-size:1.6rem;line-height:1.35;outline:0}
p{margin:.4rem 0;overflow-wrap:anywhere}#meta{color:var(--soft);white-space:pre-line}#status{margin:1.25rem 0;white-space:pre-line}
button{width:100%;min-height:3.5rem;border:0;border-radius:.75rem;background:var(--go);color:var(--goink);font:inherit;font-weight:700;font-size:1.2rem}
button:disabled{opacity:.55}button:focus-visible{outline:3px solid var(--ink);outline-offset:3px}.note{color:var(--soft);font-size:.9rem}`;

export const APP_JS = String.raw`(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const time = (ms) => new Intl.DateTimeFormat("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(ms) + " น.";
  const TEXT = {
    bad_link: "ลิงก์นี้ใช้ไม่ได้ เปิดจากปุ่มในข้อความล่าสุดอีกครั้ง",
    link_expired: "ลิงก์นี้หมดอายุแล้ว ใช้ปุ่มในข้อความล่าสุด หรือขอลิงก์ลงทะเบียนใหม่จาก IT",
    invite_used: "ลิงก์ลงทะเบียนนี้ถูกใช้ไปแล้ว ขอลิงก์ใหม่จาก IT",
    not_registered: "LINE นี้ยังไม่ได้ลงทะเบียน ขอลิงก์ลงทะเบียนจาก IT",
    not_your_unit: "เรื่องนี้ไม่ใช่ของหน่วยคุณ จึงกดรับทราบไม่ได้",
    login_again: "ต้องยืนยันกับ LINE อีกครั้ง",
    line_unavailable: "ติดต่อ LINE ไม่ได้ในตอนนี้ ลองใหม่อีกครั้ง",
    not_configured: "หน้านี้ยังตั้งค่าไม่ครบ แจ้ง IT",
  };
  let invite, token;
  let polls = 0;

  function show({ title, meta = "", status = "", button = "", run = null, note = "" }) {
    $("title").textContent = title; $("meta").textContent = meta; $("status").textContent = status; $("note").textContent = note;
    $("go").hidden = !button; $("go").textContent = button; $("go").disabled = false; $("go").onclick = run;
  }
  async function call(path) {
    let res, data;
    try {
      res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ token, idToken: liff.getIDToken() }) });
      data = await res.json();
    } catch { throw new Error("offline"); }
    if (!res.ok) throw new Error(data.error);
    return data;
  }
  const login = () => { liff.logout(); liff.login({ redirectUri: location.href }); };
  function failed(err, retry) {
    const code = err.message;
    const again = code === "login_again";
    const stop = ["bad_link", "link_expired", "invite_used", "not_registered", "not_your_unit", "not_configured"].includes(code);
    show({ title: "ยังไม่สำเร็จ", status: TEXT[code] || "เชื่อมต่อไม่ได้ ยังไม่ยืนยันว่ารับทราบแล้ว ลองใหม่อีกครั้ง", button: again ? "ยืนยันกับ LINE" : stop ? "" : "ลองใหม่", run: again ? login : retry });
  }
  function draw(v) {
    const base = { title: v.title, meta: v.unit + "\nแจ้งเมื่อ " + time(v.sent_at) };
    if (!v.registered) return show({ ...base, status: TEXT.not_registered });
    base.note = "เข้าใช้เป็น " + v.me;
    if (!v.allowed) return show({ ...base, status: TEXT.not_your_unit });
    if (v.mine) {
      if (v.mine.result === "ok") return show({ ...base, status: "รับทราบแล้ว เมื่อ " + time(v.mine.at) + (v.first && v.first.at < v.mine.at ? "\nคนแรกที่กด: " + v.first.name : "") + "\nระบบหยุดเตือนซ้ำแล้ว แต่จะเตือนอีกถ้าสถานการณ์แย่ลง" });
      if (v.mine.result === "closed") return show({ ...base, status: "เรื่องนี้คลี่คลายหรือปิดไปแล้ว ไม่ต้องกดรับทราบ" });
      if (v.mine.result === "refused") return show({ ...base, status: "ระบบของโรงพยาบาลไม่รับการกดนี้ แจ้ง IT" });
      if (++polls < 20) setTimeout(() => call("/api/event").then(draw).catch((e) => failed(e, open)), 3000);
      return show({ ...base, status: polls < 20 ? "รับการกดแล้ว กำลังรอระบบของโรงพยาบาลยืนยัน" : "รับการกดแล้ว แต่ระบบของโรงพยาบาลยังไม่ยืนยัน\nถ้ามีข้อความเตือนซ้ำ ให้โทรแจ้ง IT", button: polls < 20 ? "" : "ตรวจอีกครั้ง", run: () => { polls = 0; open(); } });
    }
    show({ ...base, status: v.first ? v.first.name + " รับทราบแล้ว เมื่อ " + time(v.first.at) : "ยังไม่มีคนรับทราบ", button: v.first ? "รับทราบด้วย" : "รับทราบ", run: press });
  }
  async function press() {
    $("go").disabled = true; $("go").textContent = "กำลังส่ง"; polls = 0;
    try { draw(await call("/api/ack")); } catch (e) { failed(e, press); }
  }
  async function open() { try { draw(await call("/api/event")); } catch (e) { failed(e, open); } }
  async function join() {
    $("go").disabled = true;
    try {
      const r = await call("/api/join");
      show({ title: "ลงทะเบียนแล้ว", meta: r.name, status: "รับทราบการเตือนของ: " + r.units.join(", ") + "\nครั้งต่อไปกดปุ่มในข้อความเตือนได้เลย" });
    } catch (e) { failed(e, join); }
  }
  async function start() {
    if (!window.liff) return failed(new Error("line_unavailable"), () => location.reload());
    try {
      const cfg = await (await fetch("/config", { cache: "no-store" })).json();
      if (!cfg.liffId) throw new Error("not_configured");
      await liff.init({ liffId: cfg.liffId });
    } catch (e) { return failed(e.message === "not_configured" ? e : new Error("line_unavailable"), () => location.reload()); }
    // LINE ใส่ค่าของเราไว้ใน liff.state ก่อน แล้วจึงย้ายมาที่ลิงก์จริง
    const outer = new URLSearchParams(location.search);
    const query = outer.has("liff.state") ? new URLSearchParams(outer.get("liff.state").replace(/^[^?]*\?/, "")) : outer;
    invite = query.get("join");
    token = invite || query.get("t");
    if (!token) return failed(new Error("bad_link"));
    if (!liff.isLoggedIn()) return liff.login({ redirectUri: location.href });
    if (!invite) return open();
    show({ title: "ลงทะเบียนผู้รับทราบ", status: "กดปุ่มเพื่อผูก LINE ของคุณกับชื่อและหน่วยที่ IT กำหนด\nห้ามส่งลิงก์นี้ให้คนอื่น", button: "ลงทะเบียน", run: join, note: "ระบบเก็บชื่อ หน่วย และเวลาที่กดรับทราบ ไม่เก็บข้อมูลผู้ป่วย" });
  }
  void start();
})();`;
