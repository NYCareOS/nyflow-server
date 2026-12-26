export const PAGE = `<!doctype html>
<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>รับทราบการแจ้งเตือน</title><link rel="stylesheet" href="/app.css"></head>
<body><main>
<p class="brand">NYFlow Notify</p>
<nav id="tabs" aria-label="จัดการคน" hidden></nav>
<div id="badges" class="badges" hidden></div>
<h1 id="title" tabindex="-1">กำลังเปิด</h1>
<p id="meta"></p>
<p id="status" role="status">รอสักครู่</p>
<p id="field" hidden><label for="name">ชื่อที่ให้แสดง</label><input id="name" maxlength="60" autocomplete="off" placeholder="เช่น แนน IPD"></p>
<ul id="list" hidden></ul>
<button id="go" hidden></button>
<p id="note" class="note"></p>
</main><script src="https://static.line-scdn.net/liff/edge/2/sdk.js" referrerpolicy="no-referrer"></script><script src="/app.js"></script></body></html>`;

export const CSS = `:root{color-scheme:light dark;--bg:#f4f6f5;--card:#fff;--ink:#17211d;--soft:#4b5852;--go:#0b6b4f;--goink:#fff;--unit-bg:#1e293b;--unit-ink:#fff;--crit-bg:#991b1b;--crit-ink:#fff;--warn-bg:#fef9c3;--warn-ink:#713f12;--warn-line:#854d0e;--info-bg:#e8f0fe;--info-ink:#1e40af;--info-line:#93c5fd;--ack-bg:#ecfdf5;--ack-ink:#065f46;--ack-line:#059669}
@media(prefers-color-scheme:dark){:root{--bg:#101614;--card:#1a2320;--ink:#eef4f1;--soft:#a9b8b1;--go:#5fd0a6;--goink:#0b1f18;--unit-bg:#e2e8f0;--unit-ink:#0f172a;--crit-bg:#fecaca;--crit-ink:#7f1d1d;--warn-bg:#2c2410;--warn-ink:#fde047;--warn-line:#facc15;--info-bg:#172554;--info-ink:#bfdbfe;--info-line:#60a5fa;--ack-bg:#064e3b;--ack-ink:#a7f3d0;--ack-line:#34d399}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:18px/1.6 system-ui,"Noto Sans Thai",sans-serif}
main{max-width:30rem;margin:0 auto;padding:1.5rem 1.25rem;background:var(--card);min-height:100vh}
.brand{margin:0;color:var(--soft);font-size:.9rem}h1{margin:.25rem 0;font-size:1.6rem;line-height:1.35;outline:0}
.badges{display:flex;flex-wrap:wrap;gap:.4rem;margin:.6rem 0 .25rem}
.pill{display:inline-flex;align-items:center;gap:.3rem;padding:.2rem .65rem;border-radius:.45rem;font-size:.88rem;font-weight:700;line-height:1.35;white-space:nowrap;border:1.5px solid transparent}
.pill-unit{background:var(--unit-bg);color:var(--unit-ink);border-color:var(--unit-bg)}
.pill-crit{background:var(--crit-bg);color:var(--crit-ink);border-color:var(--crit-bg)}
.pill-warn{background:var(--warn-bg);color:var(--warn-ink);border:2px solid var(--warn-line)}
.pill-info{background:var(--info-bg);color:var(--info-ink);border-color:var(--info-line);border-radius:999px}
.pill-open{background:var(--card);color:var(--ink);border-color:var(--ink);border-radius:999px}
.pill-ack{background:var(--ack-bg);color:var(--ack-ink);border-color:var(--ack-line);border-radius:999px}
p{margin:.4rem 0;overflow-wrap:anywhere}#meta{color:var(--soft);white-space:pre-line}#status{margin:1.25rem 0;white-space:pre-line}
button{width:100%;min-height:3.5rem;border:0;border-radius:.75rem;background:var(--go);color:var(--goink);font:inherit;font-weight:700;font-size:1.2rem}
button:disabled{opacity:.55}button:focus-visible{outline:3px solid var(--ink);outline-offset:3px}.note{color:var(--soft);font-size:.9rem}
[hidden]{display:none!important}label{display:block;font-weight:700}input{width:100%;min-height:3.25rem;margin:.35rem 0 1rem;padding:0 .9rem;border:2px solid var(--soft);border-radius:.75rem;background:var(--bg);color:var(--ink);font:inherit}
input:focus-visible{outline:3px solid var(--go);outline-offset:2px}ul{list-style:none;margin:0 0 1rem;padding:0}li{padding:1rem 0;border-top:1px solid var(--soft)}li strong{font-size:1.2rem}li p{color:var(--soft);white-space:pre-line}
nav{display:flex;gap:.5rem;margin:.75rem 0 1.25rem}nav button{min-height:3rem;font-size:1rem;background:transparent;color:var(--ink);border:2px solid var(--soft)}nav button[aria-current]{background:var(--go);color:var(--goink);border-color:var(--go)}
li img{display:block;width:100%;max-width:20rem;margin:.75rem auto;background:#fff;image-rendering:pixelated}
.pair{display:flex;gap:.75rem;margin-top:.75rem}.pair button{min-height:3rem;font-size:1.05rem}.pair .no{background:transparent;color:var(--ink);border:2px solid var(--soft)}`;

export const APP_JS = String.raw`(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const time = (ms) => new Intl.DateTimeFormat("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(ms) + " น.";
  const SEV = {
    CRITICAL: ["▲ วิกฤต", "pill-crit"],
    WARNING: ["◆ เฝ้าระวัง", "pill-warn"],
    WATCH: ["● เฝ้าดู", "pill-info"],
    INFO: ["● ข้อมูล", "pill-info"],
  };
  const TEXT = {
    bad_link: "ลิงก์นี้ใช้ไม่ได้ เปิดจากปุ่มในข้อความล่าสุดอีกครั้ง",
    link_expired: "ลิงก์นี้หมดอายุแล้ว ใช้ปุ่มในข้อความล่าสุด หรือขอลิงก์หรือ QR ลงทะเบียนใหม่จาก IT",
    invite_used: "ลิงก์ลงทะเบียนนี้ถูกใช้ไปแล้ว ขอลิงก์ใหม่จาก IT",
    not_registered: "LINE นี้ยังไม่ได้ลงทะเบียน สแกน QR ลงทะเบียนของหน่วย หรือติดต่อ IT",
    not_your_unit: "เรื่องนี้ไม่ใช่ของหน่วยคุณ จึงกดรับทราบไม่ได้",
    login_again: "ต้องยืนยันกับ LINE อีกครั้ง",
    line_unavailable: "ติดต่อ LINE ไม่ได้ในตอนนี้ ลองใหม่อีกครั้ง",
    not_approver: "LINE นี้ไม่มีสิทธิ์จัดการคน ติดต่อ IT",
    changed: "ข้อมูลคนนี้เปลี่ยนไปแล้ว จึงไม่ได้บันทึก โหลดรายชื่อใหม่ก่อน",
    bad_name: "ใส่ชื่อ 2 ถึง 60 ตัวอักษร และห้ามใส่เลขยาว",
    too_many_requests: "มีคำขอรออนุมัติเต็มแล้ว ติดต่อ IT",
    not_configured: "หน้านี้ยังตั้งค่าไม่ครบ แจ้ง IT",
  };
  let token;
  let polls = 0;

  function el(tag, text, cls) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.textContent = text;
    return e;
  }

  function show({ title, meta = "", status = "", button = "", run = null, note = "", field = false, list = null, tab = "", badges = null }) {
    $("tabs").hidden = !tab; $("tabs").replaceChildren(...(tab ? tabs(tab) : []));
    $("badges").hidden = !badges || !badges.length;
    $("badges").replaceChildren(...(badges || []).map(([text, cls]) => el("span", text, "pill " + cls)));
    $("field").hidden = !field; $("list").hidden = !list; $("list").replaceChildren(...(list || []));
    $("title").textContent = title; $("meta").textContent = meta; $("status").textContent = status; $("note").textContent = note;
    $("go").hidden = !button; $("go").textContent = button; $("go").disabled = false; $("go").onclick = run;
  }
  async function call(path, extra) {
    let res, data;
    try {
      res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ ...extra, token, idToken: liff.getIDToken() }) });
      data = await res.json();
    } catch { throw new Error("offline"); }
    if (!res.ok) throw new Error(data.error);
    return data;
  }
  const login = () => { liff.logout(); liff.login({ redirectUri: location.href }); };
  function failed(err, retry) {
    const code = err.message;
    const again = code === "login_again";
    const stop = ["bad_link", "link_expired", "invite_used", "not_registered", "not_your_unit", "not_approver", "too_many_requests", "not_configured"].includes(code);
    show({ title: "ยังไม่สำเร็จ", status: TEXT[code] || "เชื่อมต่อไม่ได้ ยังไม่ยืนยันว่าทำรายการสำเร็จ ลองใหม่อีกครั้ง", button: again ? "ยืนยันกับ LINE" : stop ? "" : "ลองใหม่", run: again ? login : retry });
  }
  function draw(v) {
    const badges = [[v.unit, "pill-unit"]];
    if (v.severity && SEV[v.severity]) badges.push(SEV[v.severity]);
    if (v.registered && v.allowed) {
      if (v.mine && v.mine.result === "ok") badges.push(["✓ รับทราบแล้ว", "pill-ack"]);
      else if (v.mine && v.mine.result === "closed") badges.push(["○ ปิดแล้ว", "pill-info"]);
      else if (v.first) badges.push(["✓ มีคนรับทราบแล้ว", "pill-ack"]);
      else if (!v.mine) badges.push(["● ยังไม่มีคนรับ", "pill-open"]);
    }
    const base = { title: v.title, badges, meta: "แจ้งเมื่อ " + time(v.sent_at) };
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
  const KEEPS = "ระบบเก็บชื่อ หน่วย และเวลาที่กดรับทราบ ไม่เก็บข้อมูลผู้ป่วย";
  function enrollForm(v, problem) {
    show({ title: v.me ? "ขอเพิ่มหน่วย" : "ขอลงทะเบียนผู้รับทราบ", meta: "หน่วย: " + v.unit, field: !v.me, button: "ส่งคำขอ", run: () => enroll(v), note: KEEPS,
      status: problem || (v.state === "refused" ? "คำขอก่อนหน้าไม่ได้รับอนุมัติ ติดต่อผู้อนุมัติก่อนส่งใหม่" : v.me ? "ส่งคำขอในชื่อ " + v.me : "ใส่ชื่อที่คนในเวรรู้จัก") + (v.other ? "\nคำขอเดิมของ " + v.other + " จะถูกแทนที่" : "") });
  }
  function drawEnroll(v) {
    if (v.state === "registered") return show({ title: "ลงทะเบียนแล้ว", meta: v.name, status: "รับทราบการเตือนของ: " + v.unit + "\nกดปุ่มในข้อความเตือนได้เลย" });
    if (v.state !== "waiting") { $("name").value = v.name || ""; return enrollForm(v); }
    show({ title: "รออนุมัติ", meta: v.name + "\nหน่วย: " + v.unit, status: "บอกรหัส " + v.code + " กับผู้อนุมัติ\nระหว่างนี้ยังกดรับทราบไม่ได้", button: "ตรวจผลอีกครั้ง", run: enrollStatus });
  }
  async function enroll(v) {
    $("go").disabled = true;
    try { drawEnroll(await call("/api/enroll", { name: $("name").value })); }
    catch (e) { if (e.message === "bad_name") enrollForm(v, TEXT.bad_name); else failed(e, () => enroll(v)); }
  }
  async function enrollStatus() { $("go").disabled = true; try { drawEnroll(await call("/api/enroll/status")); } catch (e) { failed(e, enrollStatus); } }

  function tabs(now) {
    return [["คำขอ", requests], ["รายชื่อ", people], ["QR", codes]].map(([text, run]) => {
      const b = el("button", text);
      if (text === now) b.setAttribute("aria-current", "page");
      b.onclick = () => { lock(); void run(); };
      return b;
    });
  }
  const lock = () => { for (const b of document.querySelectorAll("button")) b.disabled = true; };
  function item(name, info, buttons) {
    const li = el("li", ""), pair = el("div", "", "pair");
    for (const [text, look, run] of buttons) {
      const b = el("button", text, look);
      if (name) b.setAttribute("aria-label", text + " " + name);
      b.onclick = () => { lock(); void run(); };
      pair.append(b);
    }
    li.append(el("strong", name), el("p", info), ...(buttons.length ? [pair] : []));
    return li;
  }
  function row(r) {
    const act = (text, ok) => [text, ok ? "" : "no", () => requests("/api/decide", { id: r.id, ok }, text + " " + r.name + " แล้ว")];
    return item(r.name, "ขอหน่วย: " + r.unit + (r.has.length ? "\nมีอยู่แล้ว: " + r.has.join(", ") : "") + "\nรหัส " + r.code + " · " + time(r.at), [act("อนุมัติ", true), act("ไม่อนุมัติ", false)]);
  }
  async function requests(path = "/api/requests", extra, done = "") {
    try {
      const { requests: all } = await call(path, extra);
      show({ tab: "คำขอ", title: "คำขอลงทะเบียน", meta: all.length ? "รออนุมัติ " + all.length + " คน" : "ไม่มีคำขอรออนุมัติ", list: all.map(row), button: "โหลดใหม่", run: () => requests(),
        status: (done ? done + "\n" : "") + (all.length ? "ถามรหัสจากเจ้าตัวให้ตรงกันก่อนอนุมัติ" : "") });
    } catch (e) { failed(e, () => requests()); }
  }
  const day = (ms) => new Intl.DateTimeFormat("th-TH", { timeZone: "Asia/Bangkok", day: "numeric", month: "short", year: "numeric" }).format(ms);
  function person(p) {
    const info = p.units.join(", ") + (p.approver ? "\nเป็นผู้อนุมัติ" : "") + "\nลงทะเบียน " + day(p.at) + (p.by ? " อนุมัติโดย " + p.by : "");
    if (p.me) return item(p.name + " (คุณ)", info, []);
    const sure = (title, status, button, path, extra, done) => async () =>
      show({ title, meta: p.name + "\n" + p.units.join(", "), status, list: [item("", "", [[button, "", () => people(path, { id: p.id, ...extra }, done)], ["ไม่ทำ", "no", () => people()]])] });
    return item(p.name, info, [
      p.approver
        ? ["ถอนผู้อนุมัติ", "no", sure("ถอนจากผู้อนุมัติ?", "จะเข้าหน้านี้ไม่ได้อีก แต่ยังกดรับทราบได้ตามเดิม", "ถอนผู้อนุมัติ", "/api/approver", { on: false }, "ถอน " + p.name + " จากผู้อนุมัติแล้ว")]
        : ["ตั้งเป็นผู้อนุมัติ", "no", sure("ตั้งเป็นผู้อนุมัติ?", "จะอนุมัติคน ยกเลิกสิทธิ์คนอื่น และตั้งผู้อนุมัติเพิ่มได้เหมือนคุณ", "ตั้งเป็นผู้อนุมัติ", "/api/approver", { on: true }, "ตั้ง " + p.name + " เป็นผู้อนุมัติแล้ว\nส่งลิงก์หน้านี้ให้เจ้าตัวเก็บไว้")],
      ["ยกเลิกสิทธิ์", "no", sure("ยกเลิกสิทธิ์?", "จะกดรับทราบไม่ได้ทันที ถ้าจะกลับมาใช้ต้องสแกน QR และรออนุมัติใหม่", "ยกเลิกสิทธิ์", "/api/revoke", {}, "ยกเลิกสิทธิ์ " + p.name + " แล้ว")],
    ]);
  }
  async function people(path = "/api/people", extra, done = "") {
    try {
      const { people: all } = await call(path, extra);
      show({ tab: "รายชื่อ", title: "คนที่กดรับทราบได้", meta: all.length + " คน", status: done, list: all.map(person), button: "โหลดใหม่", run: () => people() });
    } catch (e) { failed(e, () => people()); }
  }
  async function codes(scope) {
    const pick = [["IPD", "หอผู้ป่วยใน (IPD)"], ["INFRA", "ระบบ IT"]];
    const base = { tab: "QR", title: "QR ลงทะเบียน" };
    if (!scope) return show({ ...base, status: "เลือกหน่วยที่จะทำ QR ใหม่ ใช้ได้ 30 วัน\nQR เดิมยังใช้ได้จนหมดอายุ", list: pick.map(([id, unit]) => item(unit, "", [["ทำ QR", "", () => codes(id)]])) });
    try {
      const q = await call("/api/qr", { scope });
      const li = item(q.unit, "ใช้ได้ถึง " + day(q.exp), [["คัดลอกลิงก์", "", copy], ["เลือกหน่วยอื่น", "no", () => codes()]]);
      const img = el("img", "");
      img.src = q.image; img.alt = "QR ลงทะเบียน " + q.unit;
      li.querySelector("p").after(img);
      const draw = (status) => show({ ...base, status, list: [li] });
      async function copy() {
        let ok = true;
        try { await navigator.clipboard.writeText(q.link); } catch { ok = false; }
        for (const b of li.querySelectorAll("button")) b.disabled = false;
        draw(ok ? "คัดลอกลิงก์แล้ว วางส่งให้คนในหน่วยได้เลย" : "คัดลอกไม่ได้บนเครื่องนี้ ให้สแกนจากจอหรือจับภาพหน้าจอแทน");
      }
      draw("ให้คนในหน่วยสแกนจากจอนี้ หรือจับภาพหน้าจอเก็บไว้");
    } catch (e) { failed(e, () => codes(scope)); }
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
    const kind = ["join", "enroll", "approve", "t"].find((k) => query.get(k));
    token = kind && query.get(kind);
    if (!token) return failed(new Error("bad_link"));
    if (!liff.isLoggedIn()) return liff.login({ redirectUri: location.href });
    if (kind === "t") return open();
    if (kind === "enroll") return enrollStatus();
    if (kind === "approve") return requests();
    show({ title: "ลงทะเบียนผู้รับทราบ", status: "กดปุ่มเพื่อผูก LINE ของคุณกับชื่อและหน่วยที่ IT กำหนด\nห้ามส่งลิงก์นี้ให้คนอื่น", button: "ลงทะเบียน", run: join, note: KEEPS });
  }
  void start();
})();`;
