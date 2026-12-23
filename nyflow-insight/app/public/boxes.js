"use strict";
const $ = id => document.getElementById(id), ROOM = { pharmacy: "ห้องยา", er: "ER" };
let data = null;
const el = (tag, text, props = {}) => Object.assign(document.createElement(tag), text === undefined ? {} : { textContent: text }, props);
const clock = ms => new Date(ms).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" }) + " น.";
const when = ms => new Date(ms).toDateString() === new Date(data.now).toDateString() ? clock(ms) : new Date(ms).toLocaleDateString("th-TH", { day: "numeric", month: "short" }) + " " + clock(ms);

/** คืน [ระดับสี, คำ, สิ่งที่ต้องทำ] เรียงจากเรื่องที่ต้องลงมือก่อน */
function stateOf(b) {
  if (!b.on) return ["off", "ปิดอยู่", "กล่องนี้ยังเก็บสแกนไว้ในตัวและส่งต่อเมื่อเปิดอีกครั้ง"];
  if (b.silent) return ["bad", `กล่องไม่ตอบมา ${Math.floor((data.now - b.since) / 60000)} นาที`, "ดูว่าไฟของกล่องติดไหม ถ้าติดอยู่อย่าถอดปลั๊ก เพราะสแกนที่ค้างในกล่องจะหาย " + (data.admin ? "ให้ตรวจ Wi-Fi และดูว่า IP ของกล่องเปลี่ยนไปหรือไม่" : "ให้แจ้ง IT")];
  if (b.fault?.why === "key") return ["bad", "รหัสในกล่องไม่ตรง", data.admin ? "ใส่รหัสใหม่ในหน้าตั้งค่ากล่อง ถ้าไม่มีรหัสแล้วให้กด “เปลี่ยนเครื่อง” เพื่อออกรหัสใหม่" : "สแกนถูกเก็บไว้ในกล่อง อย่าถอดปลั๊ก ให้แจ้ง IT"];
  if (b.fault?.why === "save") return ["bad", "ระบบบันทึกสแกนไม่ได้", "กล่องเก็บรายการไว้และจะส่งใหม่เอง แจ้ง IT ให้ตรวจพื้นที่ดิสก์"];
  if (b.up === false) return ["warn", "กล่องยังไม่ตอบ กำลังลองซ้ำ", ""];
  if (b.scanAt) return ["good", "ใช้งานได้", ""];
  return b.up ? ["warn", "กล่องเปิดอยู่ ยังไม่เห็นสแกน", "ลองสแกน 1 ครั้งเพื่อตรวจรหัส"] : ["warn", "กำลังตรวจ", ""];
}

async function call(body) {
  const r = await fetch("/api/boxes", body ? { method: "POST", headers: { "Content-Type": "application/json", "X-NYFlow-Boxes": "1" }, body: JSON.stringify(body) } : undefined);
  const x = await r.json().catch(() => ({ error: "ระบบตอบไม่ถูกต้อง ลองโหลดหน้าใหม่" }));
  if (r.status === 401) clearInterval(timer); // รหัสถูกเปลี่ยน ไม่ถามซ้ำทุก 5 วินาที
  if (!r.ok) throw Error(x.error);
  return x;
}

let held = false;
addEventListener("pointerdown", () => { held = true; }, true);
// ไม่ใช้ capture เพราะ blur ของปุ่มอื่นตอนเริ่มกดจะล้างค่านี้ผิดจังหวะ
for (const e of ["pointerup", "pointercancel", "blur"]) addEventListener(e, () => setTimeout(() => { held = false; }));

async function load() {
  try {
    const x = await call();
    if (held) return void setTimeout(load, 300); // วาดใหม่ตอนนิ้วกดปุ่มอยู่ การกดจะหาย
    data = x; $("msg").replaceChildren();
    const at = document.activeElement?.dataset.at; draw();
    if (at) document.querySelector(`[data-at="${at}"]`)?.focus({ preventScroll: true }); // คนใช้แป้นพิมพ์ไม่หลุดจากปุ่มเดิม
  }
  catch (e) { $("msg").replaceChildren(el("div", "โหลดสถานะไม่ได้ ข้อมูลด้านล่างอาจเก่า: " + e.message, { className: "msg bad" })); }
}

const btn = (text, onclick, className = "") => el("button", text, { type: "button", onclick, className });
function draw() {
  $("who").textContent = data.admin ? "ผู้ดูแล: " + data.who : data.who + " (ดูอย่างเดียว)";
  $("add").hidden = $("past").hidden = !data.admin;
  const bad = data.boxes.filter(b => b.clash || stateOf(b)[0] === "bad").length;
  $("sum").textContent = !data.boxes.length ? "ยังไม่มีกล่อง" : bad ? `ต้องดู ${bad} จาก ${data.boxes.length} กล่อง` : `${data.boxes.length} กล่อง`;
  const on = data.boxes.filter(b => b.on), quiet = on.filter(b => b.silent);
  document.title = (bad ? `(${bad}) ต้องดูกล่องสแกน` : "กล่องสแกน") + " | NYFlow Insight"; // เห็นจากแท็บแม้เปิดหน้าอื่นอยู่
  const text = !quiet.length ? "" : quiet.length > 1 && quiet.length === on.length ? "ทุกกล่องไม่ตอบพร้อมกัน น่าจะเป็นเครือข่ายหรือ Wi-Fi ไม่ใช่กล่องเสีย" + (data.admin ? "" : " ให้แจ้ง IT")
    : "กล่องไม่ตอบเกิน 2 นาที: " + quiet.map(b => b.name).join(", ");
  if ($("alert").textContent !== text) $("alert").replaceChildren(...(text ? [el("div", text, { className: "msg bad" })] : [])); // เปลี่ยนเมื่อข้อความเปลี่ยน โปรแกรมอ่านจอจึงไม่พูดซ้ำ
  $("list").replaceChildren(...(data.boxes.length ? data.boxes.map(card) : [el("p", data.admin ? "กด “เพิ่มกล่อง” แล้วใส่ชื่อจุดและ IP ของกล่อง ระบบจะให้รหัสไปใส่ในกล่อง" : "เมื่อ IT เพิ่มกล่องแล้ว สถานะจะขึ้นที่นี่")]));
  if (!data.admin) return;
  $("log").replaceChildren(...data.audit.map(a => { const tr = el("tr"); tr.append(el("td", when(a.at)), el("td", a.who), el("td", a.what), el("td", a.box)); return tr; }));
  const more = [];
  if (data.strangers.length) more.push(el("h2", "IP ที่พยายามต่อแต่ยังไม่อยู่ในรายการ"), ...data.strangers.map(s => el("p", `${s.ip} เมื่อ ${when(s.at)}`)));
  if (data.envIps.length) more.push(el("h2", "กล่องที่ยังตั้งค่าในไฟล์ .env"), el("p", data.envIps.join(", ") + " ยังใช้ได้ตามเดิม แต่แก้หรือปิดจากหน้านี้ไม่ได้"));
  $("extra").hidden = !more.length; $("extra").replaceChildren(...more);
}

function card(b) {
  const [level, word, todo] = stateOf(b), box = el("article", undefined, { className: "box" }), left = el("div"), acts = el("div", undefined, { className: "do" });
  left.append(el("h2", b.name), el("div", word, { className: "state " + level }),
    el("small", `${ROOM[b.room]} · IP ${b.ip} · ${b.screens.length ? "ขึ้นป้ายที่จอ " + b.screens.join(", ") : "ยังไม่ผูกจอ"}`), el("br"),
    el("small", b.scanAt ? "สแกนล่าสุด " + when(b.scanAt) : `ยังไม่เห็นสแกนตั้งแต่ ${when(Math.max(data.startedAt, 0))} (นับใหม่เมื่อระบบเริ่มใหม่หรือแก้กล่อง)`));
  if (data.admin) acts.append(btn("เปลี่ยนเครื่อง", () => replace(b)), btn("แก้ไข", () => edit(b)), b.on ? btn("ปิดกล่อง", () => off(b), "risk") : btn("เปิดกล่อง", () => quick({ action: "on", id: b.id })));
  if (data.admin && !b.on) acts.append(btn("ลบ", () => ask("ลบ " + b.name, "รหัสของกล่องนี้จะใช้ไม่ได้อีก ประวัติการแก้ไขยังอยู่", "ลบกล่อง", { action: "remove", id: b.id }), "risk"));
  for (const x of acts.children) x.dataset.at = b.id + x.textContent;
  box.append(left, acts);
  if (todo && !(data.admin && b.clash && b.up === false)) box.append(el("p", todo, { className: "note" }));
  if (b.on && b.clash && !data.admin) box.append(el("div", `มีเครื่องอื่นใช้รหัสของกล่องนี้ หรือ IP ของกล่องเปลี่ยน (เห็นเมื่อ ${when(b.clash.at)}) ให้แจ้ง IT`, { className: "note msg bad" }));
  else if (b.on && b.clash) { // กล่องเดิมยังตอบ = น่าจะเป็นรหัสหลุด ไม่ใช่ IP เปลี่ยน จึงไม่ชวนให้กดรับ
    const moved = b.up === false, n = el("div", undefined, { className: "note msg " + (moved ? "warn" : "bad") });
    n.append(el("p", moved ? `กล่องนี้น่าจะย้ายไป IP ${b.clash.ip} (เห็นเมื่อ ${when(b.clash.at)}) สแกนถูกเก็บในกล่อง รอคุณยืนยัน`
      : `มีเครื่อง IP ${b.clash.ip} ใช้รหัสของกล่องนี้เมื่อ ${when(b.clash.at)} ${b.up ? "ทั้งที่ IP เดิมยังตอบอยู่ รหัสอาจหลุด ให้กด “เปลี่ยนเครื่อง” เพื่อออกรหัสใหม่" : "กำลังตรวจว่ากล่องเดิมยังอยู่หรือไม่ รอราว 30 วินาที"}`));
    if (moved) n.append(btn(`ใช่ ใช้ IP ${b.clash.ip}`, () => quick({ action: "edit", id: b.id, ip: b.clash.ip })));
    box.append(n);
  }
  return box;
}

function open(title, parts, buttons) { $("dt").textContent = title; $("db").replaceChildren(...parts); $("de").textContent = ""; $("dend").replaceChildren(...buttons); $("form").onsubmit = null; $("dlg").showModal(); }
const close = () => $("dlg").close();
async function send(body, name) {
  for (const b of $("dend").children) b.disabled = true;
  try { const r = await call(body); r.key ? showKey(r.key, name) : close(); await load(); }
  catch (e) { $("de").textContent = e.message; for (const b of $("dend").children) b.disabled = false; }
}
async function quick(body) { try { await call(body); await load(); } catch (e) { $("msg").replaceChildren(el("div", e.message, { className: "msg bad" })); } }
const ask = (title, text, yes, body) => open(title, [el("p", text)], [btn("ไม่ทำ", close), btn(yes, () => send(body), "main")]);
const off = b => ask("ปิด " + b.name, "กล่องนี้จะส่งสแกนไม่ได้ทันที กล่องอื่นใช้ต่อได้ รายการที่ยิงระหว่างปิดจะค้างในกล่องได้ไม่เกิน 30 รายการ และหายถ้าถอดปลั๊ก", "ปิดกล่อง", { action: "off", id: b.id });

function field(id, label, value, hint) {
  const input = el("input", undefined, { id, value, autocomplete: "off" });
  return [el("label", label, { htmlFor: id }), input, ...(hint ? [el("small", hint)] : [])];
}
function details(title, b, yes, action) {
  const room = el("select", undefined, { id: "froom" });
  for (const [v, t] of Object.entries(ROOM)) room.append(el("option", t, { value: v, selected: v === b.room }));
  open(title, [...field("fname", "ชื่อจุด", b.name, "เช่น ช่องจ่ายยา 1"), el("label", "ห้อง", { htmlFor: "froom" }), room, ...field("fip", "IP ของกล่อง", b.ip, "ดูได้จากหน้าตั้งค่ากล่อง ให้ IT จอง IP นี้ไว้ถาวร"), ...field("fscr", "IP คอมที่ขึ้นป้าย", b.screens.join(", "), "ใส่ได้หลายเครื่อง คั่นด้วย , เว้นว่างได้")],
    [btn("ยกเลิก", close), el("button", yes, { className: "main" })]);
  $("form").onsubmit = e => { e.preventDefault(); send({ action, id: b.id, name: $("fname").value, room: room.value, ip: $("fip").value, screens: $("fscr").value }, $("fname").value); };
}
const edit = b => details("แก้ไข " + b.name, b, "บันทึก", "edit");
function replace(b) {
  open("เปลี่ยนเครื่องที่ " + b.name, [el("p", "ชื่อ ห้อง และจอคงเดิม รหัสเดิมจะใช้ไม่ได้ทันที"), ...field("fip", "IP ของกล่องใหม่", b.ip, "ถ้าใช้ IP เดิมไม่ต้องแก้")], [btn("ยกเลิก", close), el("button", "ออกรหัสใหม่", { className: "main" })]);
  $("form").onsubmit = e => { e.preventDefault(); send({ action: "replace", id: b.id, ip: $("fip").value }, b.name); };
}
function showKey(key, name) {
  const steps = el("ol");
  for (const t of ["กดปุ่ม BOOT ที่กล่องค้าง 3 วินาที แล้วต่อมือถือกับ Wi-Fi ของกล่อง", "เปิด 192.168.4.1 ใส่รหัสนี้ในช่อง “รหัสกล่อง” แล้วกดบันทึก", "กด “ทดสอบการเชื่อมต่อ” แล้วสแกน 1 ครั้ง"]) steps.append(el("li", t));
  open("รหัสของ " + name, [el("p", "จดหรือคัดลอกตอนนี้ ปิดหน้าต่างแล้วเปิดดูอีกไม่ได้"), el("code", key, { className: "key" }), steps], [btn("ใส่รหัสในกล่องแล้ว", close, "main")]);
}
$("dlg").addEventListener("close", () => { if (!$("dlg").open) $("db").replaceChildren(); }); // ไม่ทิ้งรหัสไว้ในหน้า และไม่ล้างหน้าต่างที่เพิ่งเปิดใหม่
$("add").onclick = () => details("เพิ่มกล่อง", { name: "", room: "pharmacy", ip: "", screens: [] }, "เพิ่มและออกรหัส", "add");
const timer = setInterval(load, 5000); load(); // แท็บที่อยู่ข้างหลังก็ต้องอัปเดต เพื่อให้ชื่อแท็บเตือนได้
