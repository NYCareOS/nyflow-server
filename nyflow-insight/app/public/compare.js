// หน้าเปรียบเทียบสองช่วง: เวลาลงทะเบียนถึงห้องยา (คำนวณที่ server หน้านี้ได้แต่ยอดรวม)
(() => {
const $ = i => document.getElementById(i);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const dt = s => new Date(s + "T00:00:00Z"), dShort = s => `${dt(s).getUTCDate()} ${MO[dt(s).getUTCMonth()]}`, dFull = s => `${dShort(s)} ${dt(s).getUTCFullYear() + 543}`;
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const spanTxt = s => `${s.from.slice(0, 4) === s.until.slice(0, 4) ? dShort(s.from) : dFull(s.from)} – ${dFull(s.until)}`;
const UNITS = { 10100: "OPD ทั่วไป", c0100: "คลินิกพิเศษ NCD", 20100: "ฉุกเฉิน ER", z0200: "หน่วยไตเทียม", other: "หน่วยอื่นรวมกัน" };
const TYPES = { all: "ทั้งหมด", walkin: "Walk-in", appt: "มาตามนัด" }, LENS = { 1: "สัปดาห์", 4: "เดือน (4 สัปดาห์)", 13: "ไตรมาส (13 สัปดาห์)" }, WASH = { 0: "ไม่เว้น", 1: "1 สัปดาห์", 2: "2 สัปดาห์", 4: "4 สัปดาห์" };
const TRUST = { fair: ["good", "เชื่อได้พอควร"], low: ["warn", "เชื่อได้น้อย"], none: ["plain", "ยังบอกไม่ได้"] };
const CLAIM = { ba: "เวลาเปลี่ยนหลังวันเริ่ม", ab: "เวลาเปลี่ยนไปจากเดิม" }; // ป้ายต้องบอกว่าเชื่อเรื่องอะไร

const DEF = { mode: "ba", unit: "10100", type: "all", ctl: "none", date: "", len: "4", wash: "2", a: "", la: "4", b: "", lb: "4", name: "" }, st = { ...DEF };
let R = null, err = "", seq = 0, busy = false, shown = "", small = false, keep = "", odd = false;
// ชื่อสิ่งที่เปลี่ยนผูกกับหน่วยและวันเริ่ม ชื่อของงานหนึ่งจึงไม่ไปโผล่ในผลของอีกงาน
const NAMES = "nyflow-cmp-names", nameKey = () => `${st.unit}/${st.date}`;
const store = {
  all() { try { const o = JSON.parse(localStorage.getItem(NAMES)); return Array.isArray(o) ? o.filter(x => Array.isArray(x) && typeof x[1] === "string") : []; } catch { return []; } },
  get() { return this.all().find(([k]) => k === nameKey())?.[1] || ""; },
  set(v) { try { localStorage.setItem(NAMES, JSON.stringify([...(v ? [[nameKey(), v]] : []), ...this.all().filter(([k]) => k !== nameKey())].slice(0, 50))); } catch { /* ปิดที่เก็บไว้ ไม่เป็นไร */ } },
};

// ที่อยู่เว็บจำตัวเลือกไว้ส่งต่อได้ ยกเว้นชื่อสิ่งที่เปลี่ยน ซึ่งเก็บในเครื่องนี้เท่านั้น
const KEYS = { ba: ["unit", "type", "ctl", "date", "len", "wash"], ab: ["unit", "type", "ctl", "a", "la", "b", "lb"] };
const LISTS = { unit: UNITS, type: TYPES, ctl: { none: 1, ...UNITS }, len: LENS, la: LENS, lb: LENS, wash: WASH };
function fromHash() {
  const [, mode, ...v] = (location.hash || "").replace(/^#/, "").split("/");
  if (!KEYS[mode]) return;
  st.mode = mode;
  odd = false;
  KEYS[mode].forEach((k, i) => {
    if (!v[i]) return;
    const ok = k in LISTS ? Object.hasOwn(LISTS[k], v[i]) : isDate(v[i]);
    st[k] = ok ? v[i] : DEF[k];
    if (!ok && v[i] !== "_") odd = true; // ลิงก์มีค่าที่ไม่รู้จัก ต้องบอก ไม่ใช่เปลี่ยนให้เงียบ ๆ
  });
  if (st.ctl === st.unit) { st.ctl = "none"; odd = true; }
}
const toHash = () => { shown = `#cmp/${st.mode}/${KEYS[st.mode].map(k => st[k] || "_").join("/")}`; history.replaceState(null, "", shown); };
const isDate = d => /^20\d\d-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d + "T00:00:00Z")) && addDays(d, 0) === d; // ระหว่างพิมพ์ปีจะได้ 0002, 0020 ยังไม่นับว่าเลือกแล้ว
/** ปี พ.ศ. 24xx-25xx แปลงเป็น ค.ศ. เพราะช่องวันที่ของเบราว์เซอร์รับแต่ ค.ศ. */
const toCE = v => (/^2[45]\d\d-/.test(v) ? `${Number(v.slice(0, 4)) - 543}${v.slice(4)}` : v);
const DAYS = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"], wday = d => dt(d).getUTCDay();
/** บรรทัดใต้ช่องวันที่: ทวนวันเป็น พ.ศ. และบอกว่าระบบนับสัปดาห์อย่างไร */
function dayNote(key, raw = st[key], broken = false) {
  const d = toCE(raw);
  if (!isDate(d)) return raw || broken ? ["bad", "วันที่ยังไม่ครบหรือใช้ไม่ได้ ใส่ปี พ.ศ. 25xx หรือ ค.ศ. 20xx"] : ["", "พิมพ์ปี พ.ศ. หรือ ค.ศ. ก็ได้"];
  const w = wday(d), txt = `วัน${DAYS[w]} ${dFull(d)}`;
  return ["", w === 1 ? txt : key === "date" ? `${txt} · เริ่มกลางสัปดาห์ จึงไม่นับทั้งสัปดาห์นั้น` : `${txt} · นับจากจันทร์ ${dShort(addDays(d, -((w + 6) % 7)))}`];
}
const ready = () => (st.mode === "ba" ? isDate(st.date) : isDate(st.a) && isDate(st.b));

const seg = (key, list, label) => `<div class="seg" role="group" aria-label="${label}">${Object.entries(list).map(([v, t]) => `<button type="button" data-k="${key}" data-v="${v}" aria-pressed="${String(st[key]) === v}">${t}</button>`).join("")}</div>`;
const pick = (key, list, label) => `<label class="fld"><span>${label}</span><select data-k="${key}">${(Array.isArray(list) ? list : Object.entries(list)).map(([v, t]) => `<option value="${v}"${String(st[key]) === v ? " selected" : ""}>${t}</option>`).join("")}</select></label>`;
const day = (key, label) => { const [c, t] = dayNote(key); return `<label class="fld"><span>${label}</span><input type="date" max="2599-12-31" data-k="${key}" aria-describedby="note_${key}" value="${isDate(st[key]) ? st[key] : ""}"><small class="day-note ${c}" id="note_${key}">${t}</small></label>`; };
const box = (label, html) => `<div class="fld"><span>${label}</span>${html}</div>`;

function formHTML() {
  const when = st.mode === "ba"
    ? `<div class="flds">${day("date", "วันเริ่มเปลี่ยน")}<label class="fld wide"><span>สิ่งที่เปลี่ยน <small>เห็นเฉพาะเครื่องนี้ ห้ามใส่ชื่อผู้ป่วย</small></span><input type="text" data-k="name" maxlength="60" placeholder="เช่น เปิดช่องคัดกรองเพิ่ม" value="${esc(st.name)}"><button type="button" class="cmp-link" id="cmpKeep" data-act="keep"${keep ? "" : " hidden"}>${keepTxt()}</button></label>
       ${box("เทียบก่อนกับหลังยาวฝั่งละ", seg("len", LENS, "ความยาวต่อฝั่ง"))}${pick("wash", WASH, "เว้นช่วงปรับตัว")}</div>`
    : `<div class="flds">${day("a", "ช่วง A เริ่ม")}${pick("la", LENS, "ช่วง A ยาว")}${day("b", "ช่วง B เริ่ม")}${pick("lb", LENS, "ช่วง B ยาว")}</div>`;
  const others = Object.entries(UNITS).filter(([u]) => u !== st.unit);
  return `<div class="cmp-mini"><p id="cmpMini">${miniTxt()}</p><button type="button" class="cmp-btn" data-act="edit">แก้ไขตัวเลือก</button></div>
    <div class="flds">${box("แบบเปรียบเทียบ", seg("mode", { ba: "ก่อน / หลัง", ab: "ช่วง A กับช่วง B" }, "แบบเปรียบเทียบ"))}${pick("unit", UNITS, "หน่วย")}${box("ประเภทการมา", seg("type", TYPES, "ประเภทการมา"))}</div>
    ${when}
    <div class="flds">${pick("ctl", [["none", "ไม่ใช้"], ...others], "หน่วยเทียบที่ไม่ได้เปลี่ยน (แนะนำ)")}<p class="mut fld-note">ถ้าหน่วยเทียบเปลี่ยนพอกัน อาจเป็นเพราะเรื่องอื่นที่เกิดทั้ง รพ. ถ้าไม่เลือก ผลจะเชื่อได้แค่ “น้อย”</p></div>`;
}
const keepTxt = () => `ใช้ชื่อเดิม “${esc(keep)}”`;
/** บรรทัดสรุปตัวเลือกบนมือถือ */
function miniTxt() {
  const len = n => LENS[n]?.split(" ")[0] || "", d = s => (isDate(s) ? dFull(s) : "ยังไม่เลือกวัน");
  return [`${UNITS[st.unit] || ""}${st.type === "all" ? "" : ` (${TYPES[st.type] || ""})`}`,
    ...(st.mode === "ba" ? [`ก่อน/หลัง ${d(st.date)}`, `ฝั่งละ${len(st.len)}`] : [`A เริ่ม ${d(st.a)} (${len(st.la)})`, `B เริ่ม ${d(st.b)} (${len(st.lb)})`]),
    UNITS[st.ctl] ? `เทียบกับ ${UNITS[st.ctl]}` : ""].filter(Boolean).join(" · ");
}

/** ผลเรียงตามเวลาจริงเสมอ: a = ช่วงเก่า b = ช่วงใหม่ ถ้าผู้ใช้เลือก B ไว้ก่อน A ให้สลับทุกค่าที่นี่ที่เดียว */
function chrono(r) {
  if (r.mode !== "ab" || r.spanB.from >= r.spanA.from) return r;
  const neg = o => ({ lo: o.lo === null ? null : 0 - o.hi, hi: o.lo === null ? null : 0 - o.lo }), P = { a: "b", b: "a" }, c = r.control;
  return { ...r, flip: true, a: r.b, b: r.a, spanA: r.spanB, spanB: r.spanA, weeks: r.weeks.map(w => ({ ...w, part: P[w.part] || w.part })), verdict: { down: "up", up: "down" }[r.verdict] || r.verdict,
    diff: r.diff && { med: 0 - r.diff.med, p80: 0 - r.diff.p80, pass: 0 - r.diff.pass, ...neg(r.diff) }, control: c && { ...c, a: c.b, b: c.a, diff: 0 - c.diff, net: 0 - c.net, ...neg(c) } };
}
const names = (r = R) => (r.mode === "ba" ? ["ก่อน", "หลัง"] : r.flip ? ["ช่วง B", "ช่วง A"] : ["ช่วง A", "ช่วง B"]);
const WAY = { ba: ["เร็วขึ้น", "ช้าลง", "เท่าเดิม"], ab: ["สั้นกว่า", "นานกว่า", "เท่ากัน"], line: ["ต่ำกว่า", "สูงกว่า", "ตรงเส้น"] };
const faster = (n, m = st.mode) => (n < 0 ? `${WAY[m][0]} ${-n} นาที` : n > 0 ? `${WAY[m][1]} ${n} นาที` : WAY[m][2]);
const rangeTxt = (d, m = st.mode) => {
  const [less, more, same] = WAY[m];
  if (d.lo === 0 || d.hi === 0) return d.lo === d.hi ? same : d.lo === 0 ? `${same} ถึง ${more} ${d.hi} นาที` : `${same} ถึง ${less} ${-d.lo} นาที`;
  return d.hi < 0 ? `${less} ${-d.hi} ถึง ${-d.lo} นาที` : d.lo > 0 ? `${more} ${d.lo} ถึง ${d.hi} นาที` : `${less} ${-d.lo} นาที ถึง ${more} ${d.hi} นาที`;
};
/** ข้อสงสัยข้อแรกแบบสั้น ใส่ในประโยคหัวข้อ เพราะคนจำหัวข้อมากกว่าป้าย */
function doubt(r) {
  const now = Math.sign(r.diff.med), t = r.trend;
  return { trend: t?.sig && Math.sign(t.ten) === now ? `${now < 0 ? "ลด" : "เพิ่ม"}อยู่ก่อนแล้ว` : "อาจเป็นแค่แนวโน้มเดิม", ctl: "ยังต่างจากหน่วยเทียบไม่ชัด", far: "สองช่วงห่างกันมาก", early: "มีข้อมูลไม่ถึง 4 สัปดาห์", partial: "ข้อมูลยังไม่ครบ",
    size: "จำนวนผู้ป่วยต่างกันมาก", quiet: "วันหยุดไม่เท่ากัน", coverage: "วิธีบันทึกอาจเปลี่ยน", mix: "สัดส่วน walk-in เปลี่ยน", retro: "เวลา ER อาจรวมเวลาตรวจรักษาและการบันทึกย้อนหลัง", noctl: "ยังไม่ได้เทียบกับหน่วยอื่น" }[r.why[0]] || "หลักฐานยังอ่อน";
}

function headline(r) {
  const who = `${UNITS[r.unit]}${r.type === "all" ? "" : ` (${TYPES[r.type]})`}`, d = r.diff.med, but = r.trust === "low" ? ` <span class="nw">แต่${doubt(r)}</span> <span class="nw">จึงยังสรุปไม่ได้</span>` : "";
  if (r.mode === "ab") {
    const part = (n, s) => `${n} <span class="when">(${spanTxt(s)})</span>`, N = names(r), A = part(N[0], r.spanA), B = part(N[1], r.spanB), meds = `<span class="nw">(${N[0].slice(-1)} ${r.a.med} · ${N[1].slice(-1)} ${r.b.med} นาที)</span>`;
    if (r.verdict === "same") return `${who}: ${B} เวลาถึงห้องยาใกล้เคียงกับ${A} ${meds}`;
    if (r.verdict === "unsure") return `${who}: ${B} กับ${A} เวลาถึงห้องยา${d ? `<span class="nw">ต่างกัน ${Math.abs(d)} นาที</span> แต่ยังแยกไม่ออกจากความแกว่งปกติ` : "เท่ากัน แต่ข้อมูลยังแกว่งจนสรุปไม่ได้"} ${meds}`;
    return `${who}: ${B} เวลาถึงห้องยา${WAY.ab[d < 0 ? 0 : 1]}${A} <span class="nw">${Math.abs(d)} นาที</span>${but} ${meds}`;
  }
  const after = `หลังวันเริ่ม${st.name ? ` “${esc(st.name)}”` : "เปลี่ยน"}`, from = `<span class="nw">(จาก ${r.a.med} เป็น ${r.b.med} นาที)</span>`;
  if (r.verdict === "same") return `${who}: ${after} เวลาถึงห้องยาใกล้เคียงเดิม ${from}`;
  if (r.verdict === "unsure") return `${who}: ${after} เวลาถึงห้องยา${d ? `<span class="nw">ต่างกัน ${Math.abs(d)} นาที</span> แต่ยังแยกไม่ออกจากความแกว่งปกติ` : "เท่าเดิม แต่ข้อมูลยังแกว่งจนสรุปไม่ได้"} ${from}`;
  if (but) return `${who}: ${after} เวลาถึงห้องยา<span class="nw">${d < 0 ? "ลดลง" : "เพิ่มขึ้น"} ${Math.abs(d)} นาที</span>${but} ${from}`;
  return `${who}: ${after} ถึงห้องยา${faster(d)} ${from}`;
}

const WHY = r => ({
  short: "มีข้อมูลไม่กี่สัปดาห์ จึงยังไม่รู้ว่าปกติแกว่งแค่ไหน",
  trend: r.trend?.sig ? `${r.mode === "ba" ? "ก่อนเริ่ม" : `ก่อนถึง${names(r)[1]} `}ก็${r.trend.ten < 0 ? "เร็วขึ้น" : "ช้าลง"}อยู่แล้ว ราว ${Math.abs(r.trend.ten)} นาทีต่อ 10 สัปดาห์` : "ยังตัดไม่ได้ว่าเป็นแนวโน้มเดิมที่ต่อเนื่องมา",
  ctl: r.control ? `หน่วยเทียบ${r.control.diff ? `ก็เปลี่ยนด้วย (${faster(r.control.diff)}) ` : "เท่าเดิม แต่"}ส่วนที่ต่างจากหน่วยเทียบยังไม่ชัด` : "",
  far: "สองช่วงห่างกันเกิน 13 สัปดาห์ จึงตรวจไม่ได้ว่าเวลาเปลี่ยนตามแนวโน้มเดิมอยู่แล้วหรือไม่",
  noctl: r.ctl ? "หน่วยเทียบไม่มีข้อมูลพอในช่วงนี้" : "ยังไม่ได้เลือกหน่วยเทียบ จึงไม่รู้ว่าหน่วยอื่นเปลี่ยนพร้อมกันหรือไม่",
  early: "แต่ละฝั่งมีข้อมูลไม่ถึง 4 สัปดาห์",
  partial: "บางช่วงยังไม่ครบ",
  size: "จำนวนผู้ป่วยต่อสัปดาห์ต่างกันเกิน 25%",
  quiet: "มีวันที่ OPD แทบไม่มีคน (น่าจะเป็นวันหยุด) ไม่เท่ากัน",
  coverage: "สัดส่วนที่มีเวลาถึงห้องยาต่างกันมาก วิธีบันทึกอาจเปลี่ยน",
  mix: `สัดส่วน walk-in เปลี่ยนจาก ${r.a?.walkin}% เป็น ${r.b?.walkin}% ลองดูแยก walk-in กับมาตามนัด`,
  retro: "เวลา ER อาจรวมเวลาตรวจรักษาและการบันทึกย้อนหลัง",
});
function warnTxt(r) {
  const [A, B] = names(), part = (s, n) => (s.done < s.weeks ? `${n}มีข้อมูลครบแค่ ${s.done} จาก ${s.weeks} สัปดาห์` : "");
  const T = { ...WHY(r), partial: `ยังไม่ครบ: ${[part(r.spanA, A), part(r.spanB, B)].filter(Boolean).join(" · ")} ผลนี้เป็นผลชั่วคราว`, missing: "บางสัปดาห์ยังไม่มีข้อมูลในระบบ จึงไม่ถูกนับ",
    dropped: "ตัดบางสัปดาห์ออก เพราะมีกลุ่มที่ไม่ถึง 10 ครั้ง", length: `สองช่วงยาวไม่เท่ากัน (${r.spanA.weeks} กับ ${r.spanB.weeks} สัปดาห์)`, ctl: "หน่วยเทียบไม่มีข้อมูลพอในช่วงนี้" };
  return [...r.warn.map(c => T[c]), [r.unit, r.ctl].includes("20100") && T.retro].filter(Boolean); // ER ต้องเตือนข้อจำกัดของเวลาทุกครั้ง แม้ผลยังไม่ชัด
}

function tableHTML(r) {
  const [A, B] = names(), { a, b, diff } = r, about = n => `ราว ${n.toLocaleString("en-US")}`, pt = n => `${(r.mode === "ba" ? ["ลดลง", "เพิ่มขึ้น"] : ["น้อยกว่า", "มากกว่า"])[n > 0 ? 1 : 0]} ${Math.abs(n)} ใน 100 ครั้ง`;
  const rows = [
    ["ค่ากลาง <small>ครึ่งหนึ่งไม่เกินนี้</small>", `${a.med} นาที`, `${b.med} นาที`, `${["down", "up"].includes(r.verdict) ? `<strong>${faster(diff.med)}</strong>` : faster(diff.med)}${diff.lo === null ? "" : `<small>น่าจะอยู่ระหว่าง ${rangeTxt(diff)}</small>`}`],
    ["8 ใน 10 ไม่เกิน", `${a.p80} นาที`, `${b.p80} นาที`, faster(diff.p80)],
    ["ถึงห้องยาใน 120 นาที <small>ยังไม่รวมรอรับยา จึงไม่ใช่ผลตามเกณฑ์</small>", `${a.pass}%`, `${b.pass}%`, diff.pass ? pt(diff.pass) : WAY[r.mode][2]],
    ["จำนวนครั้งที่ใช้คิด <small>ปัดทีละ 5 ต่อสัปดาห์</small>", about(a.n), about(b.n), `<span class="mut">เฉลี่ย ${about(Math.round(a.n / a.used))} กับ ${about(Math.round(b.n / b.used))} ต่อสัปดาห์</span>`],
  ];
  return `<div class="scroll" tabindex="0" role="region" aria-label="ตารางเปรียบเทียบ"><table class="cmp-t"><thead><tr><th scope="col">เวลาถึงห้องยา</th><th scope="col">${A}<small>${spanTxt(r.spanA)}</small></th><th scope="col">${B}<small>${spanTxt(r.spanB)}</small></th><th scope="col">ต่างกัน</th></tr></thead>
    <tbody>${rows.map(([h, ...c]) => `<tr><th scope="row">${h}</th>${c.map((x, i) => `<td data-l="${[A, B, "ต่างกัน"][i]}">${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

/** กราฟรายสัปดาห์ วาดตามความกว้างจริงเพื่อให้ตัวหนังสือบนมือถือไม่เล็กลง */
function chart(r, width) {
  const [A, B] = names(), W = Math.max(300, Math.min(1100, width)), H = 270, L = 38, Rr = 10, T = 44, Bt = 30;
  const pts = [];
  r.weeks.forEach((w, i) => { const gap = i && Date.parse(w.w) - Date.parse(r.weeks[i - 1].w) > 7 * 864e5; pts.push({ ...w, i: (pts.at(-1)?.i ?? -1) + (gap ? 2 : 1), gap }); });
  const vals = [...pts.map(p => p.med), r.a.med, r.b.med].filter(v => v !== null), lo = Math.max(0, Math.floor((Math.min(...vals) - 8) / 10) * 10), hi = Math.ceil((Math.max(...vals) + 8) / 10) * 10;
  const step = (W - L - Rr) / (pts.at(-1).i + 1), x = i => L + step * (i + 0.5), y = v => T + ((hi - v) / (hi - lo)) * (H - T - Bt), n1 = v => Math.round(v * 10) / 10;
  const tick = [10, 20, 30, 60].find(t => (hi - lo) / t <= 6) || 120, out = [];
  for (let v = Math.ceil(lo / tick) * tick; v <= hi; v += tick) out.push(`<line x1="${L}" x2="${W - Rr}" y1="${n1(y(v))}" y2="${n1(y(v))}" class="g"/><text x="${L - 6}" y="${n1(y(v) + 4)}" text-anchor="end">${v}</text>`);
  const of = part => pts.filter(p => p.part === part), edge = l => [L + step * l[0].i, L + step * (l.at(-1).i + 1)];
  const wash = of("wash");
  if (wash.length) { const [a, b] = edge(wash); out.push(`<rect x="${n1(a)}" y="${T}" width="${n1(b - a)}" height="${H - T - Bt}" class="wash"/>`); }
  let line = "";
  pts.forEach((p, i) => { if (p.med !== null) line += `${i && pts[i - 1].med !== null && !p.gap ? "L" : "M"}${n1(x(p.i))} ${n1(y(p.med))}`; });
  out.push(`<path d="${line}" class="ln"/>`);
  for (const p of pts) if (p.med !== null) out.push(`<circle cx="${n1(x(p.i))}" cy="${n1(y(p.med))}" r="${p.part === "base" || p.part === "wash" ? 2.5 : 4}" class="pt ${p.part}"><title>${dFull(p.w)}: ${p.med} นาที</title></circle>`);
  // ป้ายตัวเลขสองช่วงต้องห่างกันพอให้อ่านออก ถ้าช่วงติดกันให้ดันออกคนละข้าง
  const min = L + 40, max = W - Rr - 40, room = 88, mids = Object.fromEntries(["a", "b"].map(p => { const [a, b] = edge(of(p)); return [p, Math.min(max, Math.max(min, (a + b) / 2))]; }));
  const [l, rt] = of("a")[0].i < of("b")[0].i ? ["a", "b"] : ["b", "a"];
  if (mids[rt] - mids[l] < room) { const from = Math.min(max - room, Math.max(min, (mids.a + mids.b - room) / 2)); mids[l] = from; mids[rt] = from + room; }
  for (const [part, s, name] of [["a", r.a, A], ["b", r.b, B]]) {
    const all = of(part), [a, b] = edge(all.slice(0, all.findLastIndex(p => p.med !== null) + 1)), mid = mids[part]; // สัปดาห์ที่ยังไม่มีข้อมูลไม่ลากเส้นไปถึง
    out.push(`<line x1="${n1(a)}" x2="${n1(b)}" y1="${n1(y(s.med))}" y2="${n1(y(s.med))}" class="md ${part}"/><text x="${n1(mid)}" y="15" text-anchor="middle" class="tag ${part}">${name}</text><text x="${n1(mid)}" y="33" text-anchor="middle" class="num ${part}">${s.med} นาที</text>`);
  }
  if (r.change) { // สัปดาห์ที่มีวันเริ่มคือสัปดาห์แรกหลังช่วงก่อน
    const at = L + step * (of("a").at(-1).i + 1) + step * (Math.min(6, Math.max(0, (Date.parse(r.change) - Date.parse(of("a").at(-1).w)) / 864e5 - 7)) / 7);
    out.push(`<line x1="${n1(at)}" x2="${n1(at)}" y1="${T - 6}" y2="${H - Bt}" class="cut"/>`);
  }
  const every = Math.ceil(62 / step);
  let last = -99;
  for (const p of pts) if (p.i - last >= every && x(p.i) < W - 24) { out.push(`<text x="${n1(x(p.i))}" y="${H - 9}" text-anchor="middle">${dShort(p.w)}</text>`); last = p.i; }
  return `<svg class="run" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="ค่ากลางรายสัปดาห์ ${A} ${r.a.med} นาที ${B} ${r.b.med} นาที ตัวเลขรายสัปดาห์อยู่ใต้กราฟ">${out.join("")}</svg>${lo ? `<p class="mut">แกนตั้งเริ่มที่ ${lo} นาที ไม่ใช่ 0</p>` : ""}`;
}

const checksOf = r => {
  const t = r.trend, c = r.control;
  return [
    t && `<strong>${r.mode === "ba" ? "แนวโน้มก่อนเริ่ม" : `แนวโน้มก่อนถึง${names(r)[1]}`}:</strong> ${t.sig ? `${t.ten < 0 ? "เร็วขึ้น" : "ช้าลง"}อยู่แล้วราว ${Math.abs(t.ten)} นาทีต่อ 10 สัปดาห์` : "ไม่พบแนวโน้มที่ชัด"} · ถ้าลากเส้นเดิมต่อ ${r.mode === "ba" ? "ช่วงหลัง" : `${names(r)[1]} `}${t.gap ? `${t.gap < 0 ? "ต่ำกว่า" : "สูงกว่า"}เส้นนั้น ${Math.abs(t.gap)} นาที` : "ตรงกับเส้นนั้น"} (น่าจะอยู่ระหว่าง ${rangeTxt(t, "line")})`,
    c && `<strong>หน่วยเทียบ ${UNITS[r.ctl]}:</strong> จาก ${c.a} เป็น ${c.b} นาที (${faster(c.diff)}) · เมื่อหักออกแล้ว ${UNITS[r.unit]} ${faster(c.net)}${c.lo === null ? "" : ` (${rangeTxt(c)})`}`,
  ].filter(Boolean);
};
const PART = () => { const [A, B] = names(); return { base: "ก่อนหน้านั้น", a: A, wash: "ปรับตัว (ไม่นับ)", b: B }; };
function resultHTML(r) {
  const until = r.have.until ? `ตอนนี้มีข้อมูล ${dFull(r.have.from)} ถึง ${dFull(r.have.until)}` : "ระบบกำลังเติมข้อมูลย้อนหลัง ลองใหม่ในอีกไม่กี่นาที";
  const used = `<p class="mut">ช่วงที่ใช้จริง (สัปดาห์เต็ม จันทร์ถึงอาทิตย์): ${names()[0]} ${spanTxt(r.spanA)}${r.wash ? ` · เว้น ${r.wash} สัปดาห์${wday(r.change) === 1 ? "" : " (รวมสัปดาห์ที่มีวันเริ่ม)"}` : ""} · ${names()[1]} ${spanTxt(r.spanB)}</p>`;
  const stop = (t, d) => `<div class="card"><h2 id="cmpHead" tabindex="-1">${t}</h2><p>${d}</p>${nextHTML(r)}${used}</div>`;
  if (r.state === "overlap") return stop("สองช่วงทับกัน", "เลือกวันเริ่มหรือความยาวใหม่ให้ไม่ทับกัน ระบบนับเป็นสัปดาห์เต็ม");
  if (r.state === "notyet") return stop("ยังเทียบไม่ได้", `${r.mode === "ba" ? `ช่วง${names(r)[1]}` : names(r)[1]}ยังไม่มีสัปดาห์ที่จบครบสักสัปดาห์ ${until}`);
  if (r.state === "nodata") return stop("ข้อมูลไม่พอ", `มีช่วงที่ไม่มีข้อมูล หรือมีไม่ถึง 10 ครั้งต่อสัปดาห์ ${until}`);
  const why = r.why.map(c => WHY(r)[c]).filter(Boolean), warns = warnTxt(r).filter(t => !why.includes(t)), [cls, trust] = TRUST[r.trust];
  const checks = checksOf(r);
  return `<div class="card cmp-sum ${r.verdict}"><p class="cmp-trust"><span class="pill ${cls}">${r.verdict === "same" ? "ต่างกันไม่ถึง 5 นาที" : `${CLAIM[r.mode]}: ${trust}`}</span></p><h2 id="cmpHead" tabindex="-1">${headline(r)}</h2>
      ${r.diff.lo === null ? "" : `<p>ส่วนต่างจริงน่าจะอยู่ระหว่าง ${rangeTxt(r.diff)}</p>`}
      ${why.length ? `<p>เพราะ</p><ul>${why.map(x => `<li>${x}</li>`).join("")}</ul>` : ""}
      ${nextHTML(r)}
      <p class="mut">ผลนี้บอกว่าเวลาเปลี่ยนหรือไม่ แต่ไม่ได้พิสูจน์ว่า${r.mode === "ba" ? "สิ่งที่เริ่มทำ" : "เรื่องใด"}เป็นสาเหตุ</p></div>
    ${r.flip ? `<div class="msg warn cmp-flip"><span>ช่วง B เกิดก่อนช่วง A ผลหน้านี้จึงเรียงช่วง B ก่อน</span><button type="button" class="cmp-btn" data-act="swap">สลับให้ช่วงเก่าเป็น A</button></div>` : ""}
    ${warns.length ? `<div class="msg warn">${warns.map(x => `<div>${x}</div>`).join("")}</div>` : ""}
    <div class="card"><div class="head"><h2>สองช่วงต่างกันแค่ไหน</h2></div>${tableHTML(r)}${used}</div>
    <div class="card"><div class="head"><h2>ค่ากลางรายสัปดาห์</h2></div><div id="cmpChart"></div>
      <p class="mut cmp-key"><span><i class="k-a"></i>${names()[0]}</span><span><i class="k-b"></i>${names()[1]}</span><span><i class="k-base"></i>สัปดาห์ก่อนหน้า</span>${r.wash ? '<span><i class="k-wash"></i>ช่วงปรับตัว ไม่นับ</span>' : ""}${r.change ? '<span><i class="k-cut"></i>วันเริ่มเปลี่ยน</span>' : ""}<span>เส้นหนา = ค่ากลางทั้งช่วง (นาที)</span></p>
      <details><summary>ดูตัวเลขรายสัปดาห์</summary><div class="scroll" tabindex="0"><table><thead><tr><th>สัปดาห์เริ่ม</th><th>ช่วง</th><th>ค่ากลาง</th></tr></thead><tbody>${r.weeks.map(w => `<tr><td>${dFull(w.w)}</td><td>${PART()[w.part]}</td><td>${w.med === null ? "—" : `${w.med} นาที`}</td></tr>`).join("")}</tbody></table></div></details></div>
    ${checks.length ? `<div class="card"><h2>ตรวจซ้ำอีกทาง</h2>${checks.map(x => `<p>${x}</p>`).join("")}</div>` : ""}
    <p class="mut">นับจากลงทะเบียนถึงใบยาถึงห้องยา ยังไม่รวมรอรับยา · ${until}</p>
    ${window.nyflowReport?.bar(() => cmpReport(r), ["pdf", "csv", "png"], "ใช้เฉพาะสัปดาห์ที่จบแล้ว") ?? ""}`;
}

/** รายงานของผลที่เห็นอยู่ */
const DEF_T = "ลงทะเบียนถึงพิมพ์ใบยาที่ห้องยา ยังไม่รวมรอรับยา";
function cmpReport(r) {
  const { VAL, plain } = window.nyflowReport, N = names(r), num = v => VAL.time(v, 0), unit = UNITS[r.unit], ctl = UNITS[r.ctl], sp = [r.spanA, r.spanB];
  // ชื่อที่พิมพ์เองอาจมี HN หรือเบอร์โทรปน ถ้ามีเลขยาวให้ตัดชื่อออกทั้งชื่อ
  const kept = st.name, unsafe = /[0-9\u0e50-\u0e59](?:[\s\-/.]?[0-9\u0e50-\u0e59]){4,}/.test(kept);
  if (unsafe) st.name = "";
  try {
    const head = headline(r), why = r.why.map(c => WHY(r)[c]).filter(Boolean), warns = warnTxt(r), [, trust] = TRUST[r.trust], claim = r.verdict === "same" ? "ต่างกันไม่ถึง 5 นาที" : `${CLAIM[r.mode]}: ${trust}`;
    const filter = `${unit} · ${TYPES[r.type]} · หน่วยเทียบ: ${ctl || "ไม่ใช้"}`, both = `${N[0]} ${spanTxt(r.spanA)} · ${N[1]} ${spanTxt(r.spanB)}`, ends = [r.spanA.from, r.spanB.until].sort();
    const warn = [...new Set([claim, ...why, ...warns])].join(" · "), rows = [], add = (part, from, until, u, metric, val, of, def) => rows.push({ part, from, until, unit: u, filter: TYPES[r.type], metric, val, of, def, warn });
    [r.a, r.b].forEach((x, i) => { const s = sp[i]; for (const [m, v, of, d] of [["ค่ากลาง", num(x.med), "นาที", "ครึ่งหนึ่งไม่เกินนี้"], ["8 ใน 10 ไม่เกิน", num(x.p80), "นาที", "P80"], ["ถึงห้องยาใน 120 นาที", num(x.pass), "%", "ไม่ใช่ผลตามเกณฑ์"], ["จำนวนครั้งที่ใช้คิด", VAL.about(x.n), "ครั้ง", "ปัดทีละ 5 ต่อสัปดาห์"]]) add(N[i], s.from, s.until, unit, m, v, of, `${DEF_T} · ${d}`); });
    const df = (m, v, of, d = "ช่วงใหม่ลบช่วงเก่า ติดลบ = เร็วขึ้น") => add("ส่วนต่าง", ends[0], ends[1], unit, m, num(v), of, d);
    df("ค่ากลาง", r.diff.med, "นาที"); df("ค่ากลาง ขอบล่างที่น่าจะเป็น", r.diff.lo, "นาที"); df("ค่ากลาง ขอบบนที่น่าจะเป็น", r.diff.hi, "นาที"); df("8 ใน 10 ไม่เกิน", r.diff.p80, "นาที"); df("ถึงห้องยาใน 120 นาที", r.diff.pass, "จุดเปอร์เซ็นต์", "ช่วงใหม่ลบช่วงเก่า ติดลบ = น้อยลง");
    if (r.control) { const c = r.control; add(N[0], r.spanA.from, r.spanA.until, ctl, "ค่ากลาง (หน่วยเทียบ)", num(c.a), "นาที", DEF_T); add(N[1], r.spanB.from, r.spanB.until, ctl, "ค่ากลาง (หน่วยเทียบ)", num(c.b), "นาที", DEF_T); df("ค่ากลาง หลังหักหน่วยเทียบ", c.net, "นาที"); }
    for (const w of r.weeks) add(`รายสัปดาห์: ${PART()[w.part]}`, w.w, addDays(w.w, 6), unit, "ค่ากลางรายสัปดาห์", w.med === null ? ["", "ไม่มีข้อมูล"] : num(w.med), "นาที", DEF_T);
    const svg = chart(r, 1100), third = Math.ceil(r.weeks.length / 3), weeks = [0, 1, 2].map(i => r.weeks.slice(i * third, (i + 1) * third)).filter(x => x.length);
    const checks = checksOf(r);
    return {
      file: `NYFlow-เปรียบเทียบสองช่วง-${r.unit}-${ends[0]}_${ends[1]}`, title: "เปรียบเทียบสองช่วง", range: both, filter, dataAt: r.have.until, dataTxt: `ถึงสิ้นวัน ${dFull(r.have.until)}`, flags: unsafe ? ["ตัดชื่อสิ่งที่เปลี่ยนออก เพราะมีเลขยาวที่อาจเป็น HN หรือเบอร์โทร"] : [],
      body: `<section class="rep-sum"><p class="rep-claim">${claim}</p><h2>${head}</h2>${r.diff.lo === null ? "" : `<p>ส่วนต่างจริงน่าจะอยู่ระหว่าง ${rangeTxt(r.diff)}</p>`}${why.length ? `<p>เพราะ</p><ul>${why.map(x => `<li>${x}</li>`).join("")}</ul>` : ""}</section>
        <section><h2>สองช่วงต่างกันแค่ไหน</h2>${tableHTML(r)}</section>
        <section><h2>ค่ากลางรายสัปดาห์</h2><div class="rep-chart">${svg}</div><p><small>${KEY_TXT(r)}</small></p></section>
        ${checks.length ? `<section><h2>ตรวจซ้ำอีกทาง</h2>${checks.map(x => `<p>${x}</p>`).join("")}</section>` : ""}
        <section class="rep-weeks"><h2>ตัวเลขรายสัปดาห์</h2><div>${weeks.map(l => `<table><thead><tr><th>สัปดาห์เริ่ม</th><th>ช่วง</th><th>ค่ากลาง</th></tr></thead><tbody>${l.map(w => `<tr><td>${dFull(w.w)}</td><td>${PART()[w.part]}</td><td>${w.med === null ? "—" : `${w.med} นาที`}</td></tr>`).join("")}</tbody></table>`).join("")}</div></section>`,
      notes: [`ผลนี้บอกว่าเวลาเปลี่ยนหรือไม่ แต่ไม่ได้พิสูจน์ว่า${r.mode === "ba" ? "สิ่งที่เริ่มทำ" : "เรื่องใด"}เป็นสาเหตุ`, ...warns.filter(x => !why.includes(x)), "ใช้เฉพาะสัปดาห์เต็ม จันทร์ถึงอาทิตย์ ที่จบแล้ว"],
      defs: [["เวลาถึงห้องยา", DEF_T], ["ค่ากลาง", "ครึ่งหนึ่งใช้เวลาไม่เกินนี้"], ["8 ใน 10 ไม่เกิน", "8 ใน 10 ครั้งใช้เวลาไม่เกินนี้ (P80)"], ["จำนวนครั้ง", "ปัดทีละ 5 ต่อสัปดาห์ สัปดาห์ที่มีกลุ่มไม่ถึง 10 ครั้งไม่ถูกนับ"]],
      chart: svg, chartTitle: plain(head), chartNotes: [KEY_TXT(r), claim, ...why, ...warns.filter(x => !why.includes(x)), `${DEF_T} · ผลนี้ไม่ได้พิสูจน์สาเหตุ`], rows,
    };
  } finally { st.name = kept; }
}
const KEY_TXT = r => { const [A, B] = names(r); return [`จุดน้ำตาล = ${A}`, `จุดเขียว = ${B}`, "จุดเทา = สัปดาห์ก่อนหน้า", r.wash ? "พื้นเทา = ช่วงปรับตัว ไม่นับ" : "", r.change ? "เส้นประ = วันเริ่มเปลี่ยน" : "", "เส้นหนา = ค่ากลางทั้งช่วง (นาที)"].filter(Boolean).join(" · "); };

/** ก้าวต่อไปอย่างเดียวที่ช่วยให้ตอบได้ชัดขึ้น: [คำอธิบาย, ปุ่ม, คำสั่ง, ค่า] */
function nextOf(r) {
  const day0 = r.mode === "ba" ? "date" : "b", unsure = r.verdict === "unsure", now = Math.max(r.spanA.weeks, r.spanB.weeks);
  if (r.state === "overlap") return ["", "แก้วันเริ่มช่วง B", "goto", "b"];
  if (r.state === "notyet") return [`ดูผลเบื้องต้นได้ตั้งแต่ ${dFull(addDays(r.spanB.from, 7))}`, "เลือกวันอื่น", "goto", r.flip ? "a" : day0];
  if (r.state === "nodata") return r.have.until ? ["", "เลือกวันอื่น", "goto", day0] : ["", "ลองใหม่", "retry", ""];
  if (r.why.includes("noctl")) return [r.ctl ? "" : "ถ้ามีหน่วยที่ไม่ได้เปลี่ยนมาเทียบ จะเชื่อผลได้มากขึ้น", r.ctl ? "เลือกหน่วยเทียบอื่น" : "เลือกหน่วยเทียบ", "goto", "ctl"];
  if (!unsure && !r.why.includes("early")) return null;
  // สองช่วงที่เลือกเองขยายได้เท่าที่ไม่ทับกัน
  const longer = [13, 4].find(n => n > now && (r.mode === "ba" || addDays(r.spanA.from, 7 * n) <= r.spanB.from));
  if (longer) return ["ช่วงที่ยาวขึ้นช่วยแยกผลออกจากความแกว่งปกติ", `ลองดูเป็น${LENS[longer].split(" ")[0]}`, "longer", longer];
  if (r.spanB.done < r.spanB.weeks) return [`ช่วงใหม่จะครบและดูผลเต็มได้ตั้งแต่ ${dFull(addDays(r.spanB.until, 1))}`];
  return unsure ? [r.mode === "ba" ? "ใช้ช่วงยาวที่สุดแล้ว จึงถือว่ายังไม่พบความต่างที่ชัด" : "ลองเลือกสองช่วงที่ห่างกันพอให้ยาวขึ้นได้", ...(r.mode === "ba" ? [] : ["แก้วันเริ่ม", "goto", "a"])] : null;
}
function nextHTML(r) {
  const n = nextOf(r);
  return n ? `<p class="cmp-next">${n[0] ? `<span>${n[0]}</span>` : ""}${n[1] ? `<button type="button" class="cmp-btn cmp-go" data-act="${n[2]}" data-to="${n[3]}">${n[1]}</button>` : ""}</p>` : "";
}

const say = t => { const e = $("cmpSay"); if (e) e.textContent = t; };
const ask1 = () => (st.mode === "ba" ? "เลือกวันเริ่มเปลี่ยน" : "เลือกวันเริ่มของสองช่วง");
function paint() {
  const out = $("cmpOut");
  if (!out) return;
  const more = out.querySelector?.("details")?.open;
  const held = document.activeElement && out.contains?.(document.activeElement); // แป้นพิมพ์อยู่ในผล วาดใหม่แล้วต้องไม่หลุดไปต้นหน้า
  const note = odd ? '<div class="msg warn">ลิงก์นี้มีตัวเลือกที่ระบบไม่รู้จัก จึงใช้ค่าเริ่มต้นแทน ตรวจตัวเลือกก่อนอ่านผล</div>' : "";
  out.innerHTML = note + (err ? `<div class="msg bad cmp-flip"><span>${esc(err)}</span><button type="button" class="cmp-btn" data-act="retry">ลองใหม่</button></div>` : R ? resultHTML(R) : busy ? '<div class="card"><h2 id="cmpHead" tabindex="-1">กำลังคำนวณ…</h2></div>' : `<div class="card"><h2>${ask1()}</h2><p class="mut">ระบบนับเป็นสัปดาห์เต็ม จันทร์ถึงอาทิตย์</p></div>`);
  if (held) (out.querySelector('[data-act="retry"]') || $("cmpHead") || out).focus({ preventScroll: true });
  if (more && out.querySelector("details")) out.querySelector("details").open = true;
  plot();
  fold();
}
/** มือถือ: ย่อฟอร์มที่เลือกครบแล้วเหลือบรรทัดเดียว คำตอบจึงอยู่ในจอแรก */
function fold() {
  const form = $("cmpForm"), mini = $("cmpMini");
  form?.classList?.toggle("min", small && ready());
  if (mini) mini.textContent = miniTxt();
  bar();
}
/** แถบล่างบนมือถือ: บอกว่าต้องเลือกอะไร กำลังคำนวณ พร้อมดู หรือคำนวณไม่ได้ */
function bar() {
  const b = $("cmpBar"), t = $("cmpBarTxt"), go = $("cmpGo");
  if (!b || !t || !go) return;
  b.classList.toggle("bad", Boolean(err));
  t.textContent = !ready() ? ask1() : busy ? "กำลังคำนวณ…" : err ? "คำนวณไม่สำเร็จ" : R?.state === "ok" ? "ผลพร้อมแล้ว" : "ยังเทียบไม่ได้ ดูเหตุผล";
  go.textContent = !ready() ? "เลือกวัน" : err && !busy ? "ลองใหม่" : "ดูผล";
}
/** ระหว่างรอ ผลเก่าต้องดูออกว่าเป็นของเก่า */
function wait(on) {
  busy = on;
  const out = $("cmpOut"), b = $("cmpBusy");
  out?.classList?.toggle("stale", on && Boolean(R));
  out?.setAttribute?.("aria-busy", String(on));
  if (b) b.hidden = !(on && R);
  bar();
}
let plotted = 0;
function plot() {
  const c = $("cmpChart");
  if (c && R) { plotted = c.clientWidth; c.innerHTML = chart(R, plotted); }
}
async function ask() {
  const me = ++seq;
  if (!ready()) { toHash(); R = null; err = ""; wait(false); return paint(); }
  toHash();
  wait(true);
  if (!R || err) { R = null; err = ""; paint(); }
  fold();
  say("กำลังคำนวณ");
  const q = new URLSearchParams({ mode: st.mode, ...Object.fromEntries(KEYS[st.mode].map(k => [k, st[k]])) });
  let r = null, e = "";
  try {
    const res = await fetch(`/api/compare?${q}`, { cache: "no-store" });
    r = await res.json();
    if (!res.ok) { e = r.error || "คำนวณไม่ได้"; r = null; }
  } catch { e = "ติดต่อเครื่องกลางไม่ได้ ตรวจสายหรือ Wi-Fi แล้วกดลองใหม่"; }
  if (me !== seq) return; // ผู้ใช้เลือกใหม่ไปแล้ว ไม่เอาคำตอบเก่ามาทับ
  R = r && chrono(r); err = e;
  wait(false);
  paint();
  say(err || $("cmpHead")?.textContent || "เทียบไม่ได้ อ่านเหตุผลในผลลัพธ์");
}

/** เปลี่ยนหน่วยหรือวันเริ่มแล้ว ใช้ชื่อที่เคยใส่ไว้กับงานนั้น ถ้าไม่มีให้ว่าง แต่กดใช้ชื่อเดิมต่อได้ */
function swapName(hadDate) {
  const old = st.name || keep;
  st.name = isDate(st.date) ? store.get() : "";
  if (!st.name && old && !hadDate && isDate(st.date) && !keep) { st.name = old; store.set(old); } // พิมพ์ชื่อก่อนเลือกวัน
  keep = st.name ? "" : old;
}
function showName() {
  const i = $("cmpForm")?.querySelector('[data-k="name"]'), k = $("cmpKeep");
  if (i) i.value = st.name;
  if (k) { k.hidden = !keep; k.innerHTML = keepTxt(); }
}
const redraw = () => { $("cmpForm").innerHTML = formHTML(); };
function fillAB() { if (!isDate(st.a) || !isDate(st.b)) { const t = new Date().toISOString().slice(0, 10); st.b = addDays(t, -28); st.a = addDays(t, -56); } }

function set(key, v, el) {
  const had = isDate(st.date);
  st[key] = v;
  small = false; odd = false; // กำลังแก้ตัวเลือก ฟอร์มต้องไม่พับหนีมือ
  if (key === "name") { keep = ""; if (had) store.set(v); showName(); return paint(); }
  if (key === "unit" && st.ctl === v) st.ctl = "none";
  if (key === "unit" || key === "date") { swapName(had); showName(); }
  if (["mode", "unit", "len", "type"].includes(key)) { // ปุ่มและตัวเลือกเปลี่ยนตาม วาดฟอร์มใหม่แล้วคืนตำแหน่งแป้นพิมพ์
    if (key === "mode") { R = null; if (v === "ab") fillAB(); }
    redraw();
    $("cmpForm").querySelector(el.tagName === "BUTTON" ? `[data-k="${key}"][data-v="${v}"]` : `[data-k="${key}"]`)?.focus();
  }
  ask();
}
/** รับวันที่เมื่อพิมพ์จบ (ออกจากช่อง กด Enter หรือหยุดพิมพ์) เพราะระหว่างพิมพ์เบราว์เซอร์ส่งวันที่ผิดมาเรื่อย ๆ */
let typed = false, timer = 0;
function takeDay(el, left) {
  clearTimeout(timer);
  const k = el.dataset.k, v = toCE(el.value), ok = isDate(v), broken = Boolean(el.validity?.badInput);
  if (!ok && !left) return; // ยังพิมพ์ปีไม่จบ
  if (ok && el.value !== v) el.value = v;
  const [c, t] = dayNote(k, el.value, broken), n = $(`note_${k}`);
  if (n) { n.textContent = t; n.className = `day-note ${c}`; }
  if ((ok ? v : "") !== st[k]) set(k, ok ? v : "", el);
}
const goTo = k => { small = false; fold(); const e = $("cmpForm").querySelector(`[data-k="${k}"]`); e?.focus(); e?.scrollIntoView?.({ block: "center" }); };
const ACTS = {
  retry() { ask(); },
  goto(b) { goTo(b.dataset.to); },
  longer(b) { for (const k of st.mode === "ba" ? ["len"] : ["la", "lb"]) st[k] = b.dataset.to; redraw(); ask(); },
  keep() { st.name = keep; keep = ""; store.set(st.name); showName(); paint(); $("cmpForm").querySelector('[data-k="name"]')?.focus(); },
  edit() { goTo("mode"); },
  done() {
    if (!ready()) return goTo(st.mode === "ba" ? "date" : isDate(st.a) ? "b" : "a");
    if (err && !busy) return void ask();
    small = true; fold(); ($("cmpHead") || $("cmpOut")).focus({ preventScroll: true }); window.scrollTo?.(0, 0);
  },
  swap() { [st.a, st.la, st.b, st.lb] = [st.b, st.lb, st.a, st.la]; redraw(); ask(); },
};
const act = e => { const a = e.target.closest?.("button[data-act]"); if (a) ACTS[a.dataset.act]?.(a); return Boolean(a); };

/** อ่านตัวเลือกจากลิงก์ แล้วเริ่มใหม่ทั้งฟอร์มและผล */
function open() {
  fromHash();
  if (st.mode === "ab") fillAB();
  st.name = isDate(st.date) ? store.get() : "";
  keep = ""; R = null; err = "";
  small = ready();
}
function show(view) {
  if ($("cmpForm")) { // หน้าโหลดซ้ำทุกนาที ต้องไม่ล้างสิ่งที่กำลังกรอก
    const h = location.hash;
    if (h === shown || !shown && !KEYS[h.split("/")[1]]) return;
    if (!KEYS[h.split("/")[1]]) return toHash(); // กดเมนูหน้านี้ซ้ำ: คืนลิงก์ของสิ่งที่เห็นอยู่
    open(); redraw(); ask();
    return;
  }
  if (shown && !KEYS[location.hash.split("/")[1]]) history.replaceState(null, "", shown); // กลับมาจากเมนูอื่น ใช้ตัวเลือกเดิมต่อ
  shown = "";
  open();
  view.innerHTML = `<form class="card cmp-form" id="cmpForm">${formHTML()}</form><p id="cmpSay" class="cmp-say" role="status"></p><p id="cmpBusy" class="cmp-busy" hidden>กำลังคำนวณใหม่ ผลด้านล่างเป็นของตัวเลือกก่อนหน้า</p><div id="cmpOut" tabindex="-1"></div><div class="cmp-bar" id="cmpBar"><p id="cmpBarTxt"></p><button type="button" class="cmp-btn cmp-go" id="cmpGo" data-act="done">ดูผล</button></div>`;
  const form = $("cmpForm");
  form.addEventListener("submit", e => e.preventDefault());
  form.addEventListener("click", e => { if (act(e)) return; const b = e.target.closest?.("button[data-k]"); if (b) set(b.dataset.k, b.dataset.v, b); });
  form.addEventListener("change", e => {
    const el = e.target, k = el.dataset?.k;
    if (!k) return;
    if (!["date", "a", "b"].includes(k)) return set(k, el.value.trim(), el);
    if (!typed) return takeDay(el, true); // เลือกจากปฏิทิน
    clearTimeout(timer); timer = setTimeout(() => takeDay(el, false), 1500);
  });
  const isDay = e => e.target.type === "date";
  form.addEventListener("keydown", e => { if (!isDay(e)) return; if (e.key === "Enter") takeDay(e.target, true); else if (/^(\d|Backspace|Delete|Arrow(Up|Down))$/.test(e.key)) typed = true; });
  form.addEventListener("pointerdown", e => { if (isDay(e)) typed = false; });
  form.addEventListener("focusout", e => { if (isDay(e)) { takeDay(e.target, true); typed = false; } });
  $("cmpBar").addEventListener("click", act);
  $("cmpOut").addEventListener("click", act);
  ask();
}
window.addEventListener("resize", () => { const c = $("cmpChart"); if (c && Math.abs(c.clientWidth - plotted) > 8) plot(); });
window.nyflowCompare = { show };
})();
