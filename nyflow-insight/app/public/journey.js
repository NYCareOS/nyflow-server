(() => {
const $ = i => document.getElementById(i);
const f = n => n === null || n === undefined ? "—" : n === -2 ? "ซ่อน" : n < 0 ? "&lt;5" : n.toLocaleString("en-US");
const mins = n => n === null || n === undefined ? "—" : `${f(n)} นาที`;
const cnt = n => n === null || n === undefined || n === -2 ? f(n) : `${f(n)} ครั้ง`;
const p = (a, b) => a === null || b === null || a < 0 || b < 0 ? "ซ่อน" : b ? Math.round(100 * a / b) + "%" : "—";
// สัดส่วน { pct, bound, hid }: bound 1 = อย่างน้อย, -1 = ไม่เกิน, 2 = ประมาณ (ปัดทีละ 5), hid = มีข้อมูลแต่ซ่อนเพราะย้อนหากลุ่ม 1-4 ครั้งได้
const passTxt = x => x?.hid ? "ซ่อน" : x?.pct == null ? "—" : `${{ 1: "≥", "-1": "≤", 2: "ราว " }[x.bound] || ""}${x.pct}%`;
const lowCov = x => x?.pct != null && x.bound !== 1 && x.pct < 80; // แน่ใจว่าต่ำกว่าเกณฑ์
const highFast = x => x?.pct != null && x.bound !== -1 && x.pct >= 40;
const fastTxt = x => highFast(x) ? `<span class="pill warn">${passTxt(x)}</span>` : passTxt(x);
// ให้สีเฉพาะเมื่อขอบเขตที่รู้พอจะตัดสินได้ เช่น "≥43%" อาจดีหรือแย่ก็ได้
const passClsOf = x => x?.pct == null ? "" : x.bound === 1 ? (x.pct >= 80 ? "good" : "") : x.bound < 0 ? (x.pct < 50 ? "bad" : "") : x.pct >= 80 ? "good" : x.pct < 50 ? "bad" : "warn";
// เกณฑ์ 120 นาทีนับถึงรับยา แต่ HiWin รู้แค่เวลาถึงห้องยา ต่ำกว่าเป้าตรงนี้จึงแน่นอน ส่วนที่ถึงเป้ายังบอกไม่ได้ว่าผ่าน เลยไม่ให้สีเขียว
const rxClsOf = x => { const c = passClsOf(x); return c === "good" ? "" : c; };
const passCol = x => ({ warn: "#b45309", bad: "#9f1f17" })[rxClsOf(x)] || "#94a3b8";
const passBar = x => x?.pct == null ? `<span class="mut">${passTxt(x)}</span>` : `<span class="bar-wrap"><span class="bar-bg goal"><span class="bar-fill" style="width:${Math.min(100, x.pct)}%;background:${passCol(x)}"></span></span><b>${passTxt(x)}</b></span>`;

// เวลารับยาจริงจากคนที่สแกนที่ห้องยา มีเฉพาะยอดทั้ง รพ. แยกจุดบริการไม่ได้
const recvOf = () => SCAN?.receive?.[live ? "today" : "week"] || null;
// บอกสาเหตุให้ตรง: โหลดไม่ได้ / ตัวรับขัดข้อง / ยังไม่เปิด / ยังสแกนไม่พอ เป็นคนละเรื่องและแก้คนละคน
function scanIssue() {
  if (scanLost) return ["โหลดไม่ได้", "โหลดข้อมูลสแกนไม่ได้", "ระบบจะลองใหม่เองทุก 1 นาที ถ้าไม่หายให้แจ้ง IT"];
  if (!SCAN) return ["รอสแกน", "กำลังรอข้อมูลสแกน", ""];
  if (SCAN.state === "error") return ["ขัดข้อง", "ตัวรับสแกนไม่ทำงาน", "แจ้ง IT ให้ตรวจตัวรับสแกน"];
  if (SCAN.state === "degraded") return ["ขัดข้อง", "จับคู่สแกนกับ HiWin ไม่ได้", "ระบบจะลองใหม่เอง ถ้าไม่หายให้แจ้ง IT"];
  if (SCAN.state === "off" || !SCAN.rooms?.includes("pharmacy")) return ["รอสแกน", "ยังไม่ได้เปิดสแกนที่ห้องยา", ""];
  return null;
}
const scanBroken = () => scanLost || ["error", "degraded"].includes(SCAN?.state);
const recvTxt = r => r ? passTxt(r) : scanIssue()?.[0] || "รอสแกน";
const recvWhy = () => scanIssue()?.[1] || "ยังไม่มีวันที่สแกนรับยาครบ 5 ครั้ง";
const recvTime = r => [["ค่ากลาง", r.med], ["8 ใน 10 ไม่เกิน", r.p80]].filter(x => x[1] != null).map(([k, v]) => `${k} ${mins(v)}`).join(" · ");

// รอที่ห้องยา: พิมพ์ใบยาถึงสแกนรับยา ค่ากลางของหลายวันเอามารวมกันไม่ได้ จึงบอกเป็นช่วงรายวัน
function rxWait(J) {
  const s = (SCAN?.days || []).filter(x => x.day >= J.from && x.day <= J.until).map(x => x.pharmacy).filter(x => x?.med != null);
  if (!s.length) return { txt: scanIssue()?.[0] || "รอสแกน", sub: recvWhy(), med: null };
  if (live) return { txt: mins(s[0].med), sub: `8 ใน 10 ไม่เกิน ${mins(s[0].p80)} · สแกน ${cnt(s[0].n)}`, med: s[0].med };
  const m = s.map(x => x.med), lo = Math.min(...m), hi = Math.max(...m);
  return { txt: lo === hi ? mins(lo) : `${f(lo)}–${mins(hi)}`, sub: `ค่ากลางรายวัน จาก ${s.length} วันที่สแกนพอ`, med: null };
}

// เกณฑ์ (นาที) ที่ทำให้ขึ้น "จุดติดตาม" ใช้ค่าชุดนี้ทั้งการตัดสินและข้อความบนจอ
const LIMIT = { hxToDr: 50, regToDr: 90, lab: 45, postLab: 25 };
const LIMIT_TXT = `ขึ้น "จุดติดตาม" เมื่อค่ากลางถึงเกณฑ์: รอพบแพทย์ ${LIMIT.hxToDr} นาที · ลงทะเบียนถึงแพทย์ ${LIMIT.regToDr} นาที · ตรวจแล็บ ${LIMIT.lab} นาที · หลังผลแล็บรอแพทย์ ${LIMIT.postLab} นาที`;

function bnFlags(c) {
  // เวลา ER อาจคีย์ย้อนหลัง แสดงได้แต่ห้ามใช้ตัดสินว่าช้าหรือเร็ว
  if (c.erRetrospective) return { stepHot: false, sumHot: false, drHot: false, labSlow: false, postLabSlow: false, labHot: false, labCause: "" };
  const stepHot = (c.overall.hxToDr.med ?? 0) >= LIMIT.hxToDr, sumHot = (c.overall.regToDr.med ?? 0) >= LIMIT.regToDr, drHot = stepHot || sumHot;
  const labSlow = (c.lab.geFive.med ?? 0) >= LIMIT.lab;
  const postLabSlow = (c.bottlenecks?.postLabMed ?? 0) >= LIMIT.postLab;
  const labHot = labSlow || postLabSlow;
  const labCause = postLabSlow && !labSlow ? "หลังผลรอแพทย์" : labSlow && postLabSlow ? "แล็บ + หลังผล" : labSlow ? "ตรวจแล็บนาน" : "";
  return { stepHot, sumHot, drHot, labSlow, postLabSlow, labHot, labCause };
}

const ER_TAG = '<span class="pill warn">อาจคีย์ย้อนหลัง</span>';
const ER_NOTE = '<div class="msg warn"><strong>เวลาของ ER อาจคีย์ย้อนหลัง:</strong> ดูเป็นแนวโน้มได้ แต่ห้ามใช้เป็นเวลารอพบแพทย์จริง จนกว่าจะมีเวลาจาก NYFlow Link ER หรือ HiwinScan ER จึงไม่ให้สีหรือป้ายจุดติดตาม</div>';
const unitName = c => `<strong>${c.label}</strong>${c.erRetrospective ? ` ${ER_TAG}` : ""}`;

// ช่วงที่รอนานสุด เทียบเฉพาะช่วงที่วัดตรงได้ ไม่เอาค่ากลางสองตัวมาลบกัน
const longestOf = c => [["ลงทะเบียน → ซักประวัติ", c?.overall?.regToHx?.med], ["ซักประวัติ → พบแพทย์", c?.overall?.hxToDr?.med]]
  .filter(x => x[1] != null).sort((a, b) => b[1] - a[1])[0] || null;

// "หน่วยอื่น" รวมไตเทียมที่อยู่นานเพราะรักษา ส่วน ER เวลาไม่แน่นอน จึงไม่นำมาแข่ง
function worstOf(J) {
  const list = J.clinics.filter(c => ["10100", "c0100"].includes(c.id)).map(c => [c.label, longestOf(c)]).filter(x => x[1]).map(([w, [s, m]]) => [w, s, m]);
  const rx = rxWait(J).med;
  if (rx != null) list.push(["ห้องยา (ทั้ง รพ.)", "พิมพ์ใบยา → รับยา", rx]);
  return list.sort((a, b) => b[2] - a[2])[0] || null;
}

// แกนเวลาเดียวกันทุกแถว แท่งเข้ม = ค่ากลาง แท่งอ่อน = 8 ใน 10 ไม่เกิน เส้นตั้ง = 120 นาที
const axMax = sts => Math.max(180, Math.ceil(Math.max(0, ...sts.map(s => s?.p80 ?? s?.med ?? 0)) / 60) * 60);
const axPos = (v, max) => Math.min(100, Math.round(1000 * v / max) / 10);
function axis(st, max, { line = true, cls = "" } = {}) {
  const t = line ? `<i class="t" style="left:${axPos(120, max)}%"></i>` : "";
  if (st?.med == null) return `<span class="ax" aria-hidden="true">${t}</span>`;
  return `<span class="ax ${cls}" aria-hidden="true"><i class="p" style="width:${axPos(st.p80 ?? st.med, max)}%"></i><i class="m" style="width:${axPos(st.med, max)}%"></i>${t}</span>`;
}
const axHead = max => `<span class="ax-h"><span>0</span><span class="at" style="left:${axPos(120, max)}%">120</span><span>${max} นาที</span></span>`;
const axCls = c => c.erRetrospective || c.id === "other" ? "grey" : (c.overall.regToRx.med ?? 0) > 120 ? "over" : "";
const AX_KEY = '<p class="mut ax-key"><span><i class="m"></i>ค่ากลาง (ครึ่งหนึ่งไม่เกินนี้)</span><span><i class="p"></i>8 ใน 10 ไม่เกิน</span><span><i class="t"></i>เกณฑ์ 120 นาที</span></p>';

const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const dt = s => new Date(s.slice(0, 10) + "T00:00:00Z");
const dFull = s => `${dt(s).getUTCDate()} ${MO[dt(s).getUTCMonth()]} ${dt(s).getUTCFullYear() + 543}`;
const when = s => `${dFull(s)} ${s.slice(11)} น.`;

const VIEWS = {
  hosp: ["ภาพรวมเวลารอทั้ง รพ.", "รอนานที่ไหน"],
  opd: ["OPD ทั่วไป", "รอนานที่ช่วงไหน · 4 เส้นทาง"],
  ncd: ["คลินิก NCD / พิเศษ", "รอนานที่ช่วงไหน · 4 เส้นทาง"],
  er: ["ฉุกเฉิน ER (ESI & LOS)", "เวลาอาจคีย์ย้อนหลัง · ปลายทาง · สูตร ER"],
  support: ["แล็บ เอกซเรย์ และห้องยา", "รอรับยา · เวลาแล็บ · เอกซเรย์"],
  flow: ["ผังการไหล & รายชั่วโมง", "ผังจุดบริการ · รายชั่วโมง"],
  audit: ["คุณภาพข้อมูล (Data Audit)", "ความครอบคลุมทุกคลินิก · Zero-PII"],
};
const ROUTE_LABEL = {
  no_dx: "ไม่สั่งแล็บ/เอกซเรย์",
  lab_only: "สั่งแล็บอย่างเดียว",
  xr_only: "สั่งเอกซเรย์อย่างเดียว",
  lab_xr: "สั่งทั้งแล็บและเอกซเรย์",
};
const BAND_LABEL = {
  before08: "ก่อน 08:00 น.",
  "08_10": "08:00–09:59 น.",
  "10_12": "10:00–11:59 น.",
  after12: "12:00 น. เป็นต้นไป",
};
const OUT_LABEL = [
  ["home", "กลับบ้าน", "#0f6e66"],
  ["admit", "นอน รพ.", "#2b6cb0"],
  ["refer", "ส่งต่อ", "#d97706"],
  ["open", "ยังไม่จำหน่าย", "#64748b"],
  ["other", "อื่น ๆ", "#94a3b8"],
];

// ไม่มีค่ากลาง = มีเวลาไม่ถึง 5 ครั้ง (รวมไม่มีเลย) n = ยอดของกลุ่มนั้น
const noStat = n => n === 0 ? "—" : "ไม่ถึง 5";

function fmtStat(st, n) {
  if (st?.med == null) return `<span class="mut">${noStat(n)}</span>`;
  return `<strong>${mins(st.med)}</strong> <small>(${f(st.p25)}–${f(st.p75)}) · 8 ใน 10 ไม่เกิน ${f(st.p80)}</small>`;
}

function fmtCompact(st, n) {
  if (st?.med == null) return noStat(n);
  return mins(st.med);
}

function table(h, rows) {
  return `<div class="scroll" tabindex="0"><table><thead><tr>${h.map(x => `<th>${x}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(x => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function covBadge(x) {
  return lowCov(x) ? `<span class="pill bad">${passTxt(x)} ⚠</span>` : x?.pct == null ? `<span class="mut">${passTxt(x)}</span>` : passTxt(x);
}

/* ไอคอนจาก Lucide (lucide.dev) ฝังไว้ในหน้า ไม่ต้องต่อเน็ต
ISC License. Copyright (c) 2026 Lucide Icons and Contributors
Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted,
provided that the above copyright notice and this permission notice appear in all copies.
THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR
CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT,
NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE. */
const ICON = {
  hx: '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>', // clipboard-list
  dr: '<path d="M11 2v2"/><path d="M5 2v2"/><path d="M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1"/><path d="M8 15a6 6 0 0 0 12 0v-3"/><circle cx="20" cy="10" r="2"/>', // stethoscope
  lab: '<path d="M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2"/><path d="M6.453 15h11.094"/><path d="M8.5 2h7"/>', // flask-conical
  xr: '<path d="M17 10c.7-.7 1.69 0 2.5 0a2.5 2.5 0 1 0 0-5 .5.5 0 0 1-.5-.5 2.5 2.5 0 1 0-5 0c0 .81.7 1.8 0 2.5l-7 7c-.7.7-1.69 0-2.5 0a2.5 2.5 0 0 0 0 5c.28 0 .5.22.5.5a2.5 2.5 0 1 0 5 0c0-.81-.7-1.8 0-2.5Z"/>', // bone
  rx: '<path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7"/><path d="m8.5 8.5 7 7"/>', // pill
  got: '<path d="M2 21a8 8 0 0 1 13.292-6"/><circle cx="10" cy="8" r="5"/><path d="m16 19 2 2 4-4"/>', // user-round-check
};
// ชื่อช่วงอยู่ข้างไอคอนเสมอ โปรแกรมอ่านหน้าจอจึงข้ามไอคอนได้
const icons = keys => `<span class="ics" aria-hidden="true">${keys.map(k => `<svg viewBox="0 0 24 24">${ICON[k]}</svg>`).join("")}</span>`;

// แยก "แต่ละช่วง" ออกจาก "นับรวมจากลงทะเบียน" ให้เห็นว่าเป็นเวลาคนละแบบ บวกกันไม่ได้
function stepsHTML(c) {
  const o = c.overall, bn = c.bottlenecks || {}, recv = recvOf();
  const { stepHot, sumHot, labSlow, postLabSlow } = bnFlags(c), top = c.erRetrospective ? null : longestOf(c)?.[0];
  const post = bn.postLabMed != null ? { med: bn.postLabMed, p80: bn.postLabP80 } : null;
  const only = id => c.routes?.find(r => r.id === id), postXr = only("xr_only")?.dxAtToDr;
  const er = c.erRetrospective, lab = c.lab.geFive, xr = c.xr.stats, fast = c.lab.zeroToFour;
  const max = axMax([o.regToHx, o.hxToDr, lab, xr, ...(er ? [] : [post, postXr]), o.regToDr, o.regToRx, recv]);
  const mark = (name, hot, extra = "") => [top === name ? '<span class="pill navy">นานสุด</span>' : "", hot ? '<span class="pill bad">จุดติดตาม</span>' : "", extra].filter(Boolean).join(" ");
  const row = (ic, name, st, opt, note, none = noStat(c.n)) => `<tr><th scope="row"><span class="step">${icons(ic)}<span>${name}</span></span></th><td>${st?.med != null ? `<strong>${mins(st.med)}</strong>` : `<span class="mut">${none}</span>`}</td><td class="axc">${axis(st, max, opt)}</td><td data-l="8 ใน 10 ไม่เกิน">${st?.p80 != null ? mins(st.p80) : "—"}</td><td class="l">${note}</td></tr>`;
  const cls = c.erRetrospective ? "grey" : "";
  const S1 = "ลงทะเบียน → ซักประวัติ", S2 = "ซักประวัติ → พบแพทย์";
  return `<div class="scroll" tabindex="0" role="region" aria-label="เวลารอรายช่วง ${c.label}"><table class="waits"><thead><tr><th scope="col">ช่วง</th><th scope="col">ค่ากลาง</th><th scope="col" class="axc">${axHead(max)}</th><th scope="col">8 ใน 10 ไม่เกิน</th><th scope="col" class="l">หมายเหตุ</th></tr></thead>
    <tbody><tr class="grp"><th colspan="5" scope="rowgroup">รอแต่ละช่วง</th></tr>
    ${row(["hx"], S1, o.regToHx, { line: false, cls }, mark(S1, false))}
    ${row(["dr"], S2, o.hxToDr, { line: false, cls: cls || (stepHot ? "hot" : "") }, mark(S2, stepHot))}
    </tbody><tbody><tr class="grp"><th colspan="5" scope="rowgroup">เฉพาะคนส่งตรวจ <small>ซ้อนกับช่วงด้านบนได้ จึงไม่ควรเอามาบวกกัน</small></th></tr>
    ${row(["lab"], "รับสิ่งส่งตรวจ → ผลแล็บออก", lab, { line: false, cls: cls || (labSlow ? "hot" : "") }, mark("", labSlow, fast?.pct ? `ไม่นับรายการที่ไม่ถึง 5 นาที (${passTxt(fast)})` : "นับเฉพาะ 5 นาทีขึ้นไป"), noStat(c.lab.total))}
    ${er ? "" : row(["lab", "dr"], "ผลแล็บออก → พบแพทย์", post, { line: false, cls: postLabSlow ? "hot" : "" }, mark("", postLabSlow, "คนสั่งแล็บอย่างเดียว"), noStat(only("lab_only")?.n))}
    ${row(["xr"], "สั่งเอกซเรย์ → ถ่ายภาพ", xr, { line: false, cls }, "รวมรอคิวเอกซเรย์", noStat(c.xr.total))}
    ${er ? "" : row(["xr", "dr"], "ถ่ายภาพ → พบแพทย์", postXr, { line: false }, "คนสั่งเอกซเรย์อย่างเดียว", noStat(only("xr_only")?.n))}
    </tbody><tbody><tr class="grp"><th colspan="5" scope="rowgroup">นับรวมตั้งแต่ลงทะเบียน</th></tr>
    ${row(["dr"], "ถึงพบแพทย์", o.regToDr, { cls: cls || (sumHot ? "hot" : "") }, mark("", sumHot))}
    ${row(["rx"], "ถึงห้องยา", o.regToRx, { cls: cls || ((o.regToRx.med ?? 0) > 120 ? "over" : "") }, c.erRetrospective ? "" : "ยังไม่รวมรอรับยา", noStat(c.flow.rxTotal))}
    ${c.part ? "" : row(["got"], "ถึงรับยาจริง", recv, {}, recv ? `ทั้ง รพ. จากสแกน ${cnt(recv.n)}` : `ทั้ง รพ. · ${recvWhy()}`, recv ? "ซ่อน" : recvTxt(null))}
    </tbody></table></div>${AX_KEY}`;
}

function labNote(c) {
  const bn = c.bottlenecks || {}, { labSlow, labHot, labCause } = bnFlags(c), d = bn.labDeltaHx;
  const cmp = d == null ? "" : d === 0 ? "คนสั่งแล็บรอแพทย์เท่ากับคนไม่สั่งตรวจ" : `คนสั่งแล็บอย่างเดียวรอแพทย์${d > 0 ? "นานกว่า" : "สั้นกว่า"}คนไม่สั่งตรวจ <strong>${mins(Math.abs(d))}</strong>`;
  const lab = c.lab.geFive.med != null ? `ตรวจแล็บค่ากลาง <strong>${mins(c.lab.geFive.med)}</strong>${labSlow ? ` (ถึงเกณฑ์ ${LIMIT.lab})` : ""} ไม่นับรายการที่รับกับออกผลห่างกันไม่ถึง 5 นาที` : "";
  return `<div class="lab-branch ${labHot ? "hot" : ""}"><strong>คนที่ตรวจแล็บ${labCause ? ` (${labCause})` : ""}:</strong> ${[lab, cmp].filter(Boolean).join(" · ") || "ยังมีเวลาไม่ถึง 5 ครั้ง"}</div>
  <p class="mut">${LIMIT_TXT}<br>ค่ากลางแต่ละแถวมาจากคนที่มีเวลาช่วงนั้น จึงบวกกันไม่ได้ และแถวล่างอาจสั้นกว่าแถวบนได้</p>`;
}

function drawSankey(c) {
  const fl = c.flow;
  const total = fl.total > 0 ? fl.total : 0;
  const routes = [
    ["no_dx", "ไม่สั่งตรวจ", "#0f6e66"],
    ["lab_only", "แล็บอย่างเดียว", "#0e7490"],
    ["xr_only", "เอกซเรย์อย่างเดียว", "#b45309"],
    ["lab_xr", "แล็บ + เอกซเรย์", "#b42318"],
  ];
  const W = 760, H = 260;
  const leftX = 16, midX = 280, rightX = 560, boxW = 180;
  const yPos = [24, 84, 144, 204];
  const paths = [];
  const nodes = [];

  nodes.push(`<rect x="${leftX}" y="62" width="164" height="126" rx="10" fill="#102e42"/>`);
  nodes.push(`<text x="${leftX + 12}" y="94" fill="#9ad8d5" font-size="12.5" font-weight="700">ลงทะเบียน (vstdttm)</text>`);
  nodes.push(`<text x="${leftX + 12}" y="124" fill="#ffffff" font-size="22" font-weight="700">${f(fl.total)} ครั้ง</text>`);
  nodes.push(`<text x="${leftX + 12}" y="150" fill="#cbd5e1" font-size="11.5">มีเวลาซักประวัติ: ${passTxt(c.overall.hxCov)}</text>`);
  nodes.push(`<text x="${leftX + 12}" y="170" fill="#cbd5e1" font-size="11.5">มีเวลาพบแพทย์: ${passTxt(c.overall.drCov)}</text>`);

  routes.forEach(([rid, label, color], i) => {
    const val = fl.routes[rid] ?? 0;
    const w = total > 0 && val > 0 ? Math.max(4, Math.round((val / total) * 44)) : val < 0 ? 4 : 2;
    const y = yPos[i];
    const startY = 95 + i * 20;
    paths.push(`<path d="M ${leftX + 164} ${startY} C ${leftX + 220} ${startY}, ${midX - 50} ${y + 22}, ${midX} ${y + 22}" fill="none" stroke="${color}" stroke-opacity="${val > 0 ? 0.45 : 0.15}" stroke-width="${w}"/>`);
    nodes.push(`<rect x="${midX}" y="${y}" width="${boxW}" height="44" rx="8" fill="#ffffff" stroke="${color}" stroke-width="2"/>`);
    nodes.push(`<text x="${midX + 10}" y="${y + 18}" fill="#17354a" font-size="13" font-weight="700">${label}</text>`);
    nodes.push(`<text x="${midX + 10}" y="${y + 35}" fill="#496273" font-size="12.5">${f(val)} ครั้ง (${p(val, fl.total)})</text>`);

    const rxVal = fl.rxByRoute[rid] ?? 0;
    const rw = total > 0 && rxVal > 0 ? Math.max(3, Math.round((rxVal / total) * 32)) : rxVal < 0 ? 3 : 1.5;
    paths.push(`<path d="M ${midX + boxW} ${y + 22} C ${midX + boxW + 45} ${y + 22}, ${rightX - 45} 62, ${rightX} 62" fill="none" stroke="#0f6e66" stroke-opacity="${rxVal > 0 ? 0.35 : 0.1}" stroke-width="${rw}"/>`);
  });

  nodes.push(`<rect x="${rightX}" y="24" width="184" height="76" rx="10" fill="#e5f5f2" stroke="#0f6e66" stroke-width="2"/>`);
  nodes.push(`<text x="${rightX + 12}" y="50" fill="#0f6e66" font-size="13" font-weight="700">ใบยาเข้าห้องยา (prtdttm)</text>`);
  nodes.push(`<text x="${rightX + 12}" y="78" fill="#102e42" font-size="19" font-weight="700">${f(fl.rxTotal)} ครั้ง <tspan font-size="13" fill="#496273">(${p(fl.rxTotal, fl.total)})</tspan></text>`);

  const outRows = OUT_LABEL.filter(([k]) => (fl.outcomes[k] ?? 0) !== 0);
  nodes.push(`<rect x="${rightX}" y="116" width="184" height="132" rx="10" fill="#ffffff" stroke="#d4e0e6" stroke-width="1.5"/>`);
  nodes.push(`<text x="${rightX + 12}" y="138" fill="#17354a" font-size="13" font-weight="700">สถานะจำหน่าย (ovstost)</text>`);
  (outRows.length ? outRows : [["home", "ยังไม่มีข้อมูล", "#94a3b8"]]).slice(0, 4).forEach(([k, lbl, col], idx) => {
    const oy = 160 + idx * 22;
    nodes.push(`<circle cx="${rightX + 16}" cy="${oy - 4}" r="4.5" fill="${col}"/>`);
    nodes.push(`<text x="${rightX + 28}" y="${oy}" fill="#17354a" font-size="12.5">${lbl}: ${f(fl.outcomes[k] ?? 0)}</text>`);
  });

  return `<div class="sankey-wrap"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="แผนภาพเส้นทางผู้ป่วย">${paths.join("")}${nodes.join("")}</svg></div>`;
}

function drawStations(c) {
  const { drHot, labHot, labCause } = bnFlags(c);
  const pass = c.overall.rx120, recv = recvOf();
  const noDxN = c.flow.routes?.no_dx ?? 0;
  const labN = c.lab.total ?? 0;
  const xrN = c.xr.total ?? 0;

  const boxStyle = (hot, dashed) => {
    if (hot) return { fill: "#fff5f5", stroke: "#9f1f17", sw: 2, title: "#9f1f17", val: "#9f1f17" };
    if (dashed) return { fill: "#e6f4f1", stroke: "#0f6e66", sw: 1.5, dash: ' stroke-dasharray="5,4"', title: "#0f6e66", val: "#102e42" };
    return { fill: "#ffffff", stroke: "#102e42", sw: 1.5, title: "#496273", val: "#102e42" };
  };

  const node = (x, y, w, h, eyebrow, main, sub, opts = {}) => {
    const st = boxStyle(opts.hot, opts.dashed);
    const lbl = opts.badge || "จุดติดตาม";
    const bw = Math.max(58, lbl.length * 7 + 16);
    const badge = opts.hot
      ? `<rect x="${x + w - bw - 6}" y="${y - 10}" width="${bw}" height="20" rx="10" fill="#9f1f17"/><text x="${x + w - bw / 2 - 6}" y="${y + 4}" text-anchor="middle" fill="#ffffff" font-size="11.5" font-weight="700">${lbl}</text>`
      : "";
    return `<g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${st.fill}" stroke="${st.stroke}" stroke-width="${st.sw}"${st.dash || ""}/>
      ${badge}
      <text x="${x + 12}" y="${y + 24}" fill="${st.title}" font-size="13" font-weight="700">${eyebrow}</text>
      <text x="${x + 12}" y="${y + 52}" fill="${st.val}" font-size="20" font-weight="700">${main}</text>
      <text x="${x + 12}" y="${y + h - 12}" fill="#496273" font-size="12.5">${sub}</text>
    </g>`;
  };

  const regSub = pass?.pct != null && !c.erRetrospective ? `≤120 นาที: ${passTxt(pass)}` : "ยอดรวม ไม่มี HN";
  const hxMain = c.overall.regToHx.med != null ? mins(c.overall.regToHx.med) : noStat(c.n);
  const hxSub = c.overall.regToHx.p80 != null ? `8 ใน 10 ≤${mins(c.overall.regToHx.p80)}` : "รอข้อมูล ≥5";
  const labMain = c.lab.geFive.med != null ? mins(c.lab.geFive.med) : noStat(labN);
  const labSub = c.bottlenecks?.postLabMed != null ? `หลังผลรอแพทย์ ${mins(c.bottlenecks.postLabMed)}` : cnt(labN);
  const xrMain = c.xr.stats.med != null ? mins(c.xr.stats.med) : noStat(xrN);
  const xrSub = c.xr.stats.p80 != null ? `8 ใน 10 ≤${mins(c.xr.stats.p80)} · ${cnt(xrN)}` : cnt(xrN);
  const drMain = c.overall.hxToDr.med != null ? mins(c.overall.hxToDr.med) : noStat(c.n);
  const drSub = c.overall.regToDr.med != null ? `นับรวม ${mins(c.overall.regToDr.med)}` : `เวลาครบ ${passTxt(c.overall.drCov)}`;
  const rxSub = recv ? "ทั้ง รพ. ≤120 นาที" : `ใบยา ${cnt(c.flow.rxTotal)}`;
  const rxLong = recv ? `ทั้ง รพ. รับยาใน 120 นาที · สแกน ${cnt(recv.n)}` : `${recvWhy()} · พิมพ์ใบยา ${cnt(c.flow.rxTotal)}`;

  // Editorial Orthogonal SVG (desktop) + accessible vertical station list (mobile <=960px)
  const svg = `<div class="sankey-wrap station-map"><svg viewBox="0 0 960 320" role="img" aria-label="ผังจุดบริการโรงพยาบาลน้ำยืน (${c.label}): ลงทะเบียน ${cnt(c.n)} ไปซักประวัติ ${hxMain} แยกตรวจแล็บ ${labMain} และเอกซเรย์ ${xrMain} รวมที่ห้องตรวจแพทย์ ${drMain} และรับยาจริง ${recvTxt(recv)}">
    <defs>
      <marker id="nyArr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1 L 9 5 L 1 9 z" fill="#496273"/>
      </marker>
      <marker id="nyArrHot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1 L 9 5 L 1 9 z" fill="#9f1f17"/>
      </marker>
      <marker id="nyArrTeal" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1 L 9 5 L 1 9 z" fill="#0f6e66"/>
      </marker>
    </defs>

    <line x1="172" y1="160" x2="212" y2="160" stroke="#496273" stroke-width="2" marker-end="url(#nyArr)"/>
    <path d="M 372 132 L 388 132 Q 396 132 396 124 L 396 60 Q 396 52 404 52 L 420 52" fill="none" stroke="${labHot ? "#9f1f17" : "#496273"}" stroke-width="${labHot ? 2 : 1.5}" marker-end="url(#${labHot ? "nyArrHot" : "nyArr"})"/>
    <line x1="372" y1="160" x2="636" y2="160" stroke="#0f6e66" stroke-width="2" marker-end="url(#nyArrTeal)"/>
    <rect x="440" y="147" width="136" height="26" rx="13" fill="#ffffff" stroke="#d4e0e6" stroke-width="1"/>
    <text x="508" y="164" text-anchor="middle" fill="#0f6e66" font-size="12.5" font-weight="700">ไม่สั่งตรวจ ${f(noDxN)}</text>
    <path d="M 372 188 L 388 188 Q 396 188 396 196 L 396 260 Q 396 268 404 268 L 420 268" fill="none" stroke="#496273" stroke-width="1.5" marker-end="url(#nyArr)"/>
    <path d="M 592 52 L 608 52 Q 616 52 616 60 L 616 124 Q 616 132 624 132 L 636 132" fill="none" stroke="${labHot ? "#9f1f17" : "#496273"}" stroke-width="${labHot ? 2 : 1.5}" marker-end="url(#${labHot ? "nyArrHot" : "nyArr"})"/>
    <path d="M 592 268 L 608 268 Q 616 268 616 260 L 616 196 Q 616 188 624 188 L 636 188" fill="none" stroke="#496273" stroke-width="1.5" marker-end="url(#nyArr)"/>
    <line x1="788" y1="160" x2="820" y2="160" stroke="#0f6e66" stroke-width="1.5" stroke-dasharray="4,3" marker-end="url(#nyArrTeal)"/>

    ${node(16, 112, 156, 96, "1. ลงทะเบียน", cnt(c.n), regSub)}
    ${node(216, 112, 156, 96, "2. ซักประวัติ", hxMain, hxSub)}
    ${node(424, 12, 168, 84, "3A. ห้องแล็บ", labMain, labSub, { hot: labHot, badge: labCause || "จุดติดตาม" })}
    ${node(424, 224, 168, 84, "3B. เอกซเรย์", xrMain, xrSub)}
    ${node(640, 112, 148, 96, "4. ห้องตรวจแพทย์", drMain, drSub, { hot: drHot, badge: "จุดติดตาม" })}
    ${node(824, 112, 124, 96, "5. รับยาจริง", recvTxt(recv), rxSub, { dashed: true })}
  </svg></div>`;

  const mobileList = `<div class="station-list">
    <div class="st-box"><span class="mut">1. ลงทะเบียน</span><b>${cnt(c.n)}</b><span class="mut">${regSub}</span></div>
    <div class="st-box"><span class="mut">2. ซักประวัติ</span><b>${hxMain}</b><span class="mut">${hxSub}</span></div>
    <div class="st-box ${labHot ? "hot" : ""}"><span class="mut">3A. ห้องแล็บ${labCause ? ` · ${labCause}` : ""}</span><b>${labMain}</b><span class="mut">${labSub}</span></div>
    <div class="st-box"><span class="mut">3B. เอกซเรย์</span><b>${xrMain}</b><span class="mut">${xrSub}</span></div>
    <div class="st-box ${drHot ? "hot" : ""}"><span class="mut">4. ห้องตรวจแพทย์ (ซักประวัติ→แพทย์)</span><b>${drMain}</b><span class="mut">${drSub}</span></div>
    <div class="st-box scan"><span class="mut">5. รับยาจริง</span><b>${recvTxt(recv)}</b><span class="mut">${rxLong}</span></div>
  </div>`;

  return svg + mobileList;
}

function heatLevel(med) {
  if (med === null || med === undefined) return "hm-l0";
  if (med > 120) return "hm-l4";
  if (med >= 75) return "hm-l3";
  return "hm-l1";
}

// แยกสองกอง: waits = คนไข้รอนาน, quality = ตัวเลขยังเชื่อไม่ได้เต็มที่ (top = จอทีวีแสดงอยู่แล้ว)
function buildRules(J) {
  const waits = [], quality = [], recv = recvOf(), recvCls = passClsOf(recv);
  if (recvCls === "bad" || recvCls === "warn") {
    waits.push({
      sev: recvCls === "bad" ? "high" : "med", badge: "ต่ำกว่าเป้า", top: true,
      title: `ทั้ง รพ. รับยาใน 120 นาที ${passTxt(recv)} (เป้า ≥80%)`,
      desc: `${[recvTime(recv), `จากที่สแกนรับยา ${cnt(recv.n)}`].filter(Boolean).join(" · ")}`,
    });
  }
  for (const c of J.clinics) {
    if (c.id === "all" || c.erRetrospective) continue;
    const { drHot, labSlow, postLabSlow, labHot } = bnFlags(c), o = c.overall, b08 = c.bands.find(b => b.id === "before08");
    if (b08 && rxClsOf(b08.rx120) === "bad") {
      waits.push({
        sev: "high", badge: "มาเช้ารอนาน",
        title: `${c.label}: คนที่มาก่อน 08:00 น. ถึงห้องยาใน 120 นาทีเพียง ${passTxt(b08.rx120)}`,
        desc: `${b08.regToRx.med != null ? `ค่ากลางถึงห้องยา ${mins(b08.regToRx.med)} ` : ""}ยังไม่รวมรอรับยา · ลองเหลื่อมเวลานัดหรือเจาะเลือดล่วงหน้า`,
      });
    }
    if (c.bottlenecks?.labDeltaHx != null && c.bottlenecks.labDeltaHx >= 25) {
      waits.push({
        sev: "high", badge: "รอเพราะแล็บ",
        title: `${c.label}: คนสั่งแล็บรอแพทย์นานกว่าคนไม่สั่งตรวจ ${mins(c.bottlenecks.labDeltaHx)}`,
        desc: c.bottlenecks.postLabMed != null && !postLabSlow
          ? `หลังผลแล็บออกยังรอพบแพทย์ต่อ ค่ากลาง ${mins(c.bottlenecks.postLabMed)}`
          : "เทียบคนสั่งแล็บอย่างเดียวกับคนไม่สั่งตรวจ",
      });
    }
    if (drHot && c.id !== "other") {
      const byStep = bnFlags(c).stepHot;
      waits.push({
        sev: "high", badge: "จุดติดตาม", top: true,
        title: byStep ? `${c.label}: ซักประวัติแล้วรอพบแพทย์ ค่ากลาง ${mins(o.hxToDr.med)}` : `${c.label}: ลงทะเบียนถึงพบแพทย์ ค่ากลาง ${mins(o.regToDr.med)}`,
        desc: `เกณฑ์ติดตาม ${mins(byStep ? LIMIT.hxToDr : LIMIT.regToDr)}`,
      });
    }
    // ใช้ธงเดียวกับผังการไหล ห้องแล็บที่ขึ้นแดงในผังจึงอยู่ในรายการนี้เสมอ
    if (labHot) {
      waits.push({
        sev: "high", badge: "จุดติดตาม",
        title: `${c.label}: ${[labSlow ? `ตรวจแล็บค่ากลาง ${mins(c.lab.geFive.med)}` : "", postLabSlow ? `ผลแล็บออกแล้วรอพบแพทย์ ค่ากลาง ${mins(c.bottlenecks.postLabMed)}` : ""].filter(Boolean).join(" · ")}`,
        desc: `เกณฑ์ติดตาม ${[labSlow ? `ตรวจแล็บ ${mins(LIMIT.lab)}` : "", postLabSlow ? `หลังผลแล็บ ${mins(LIMIT.postLab)}` : ""].filter(Boolean).join(" · ")} · เฉพาะคนตรวจแล็บ`,
      });
    }
    if (lowCov(c.lab.cov) || highFast(c.lab.zeroToFour)) {
      const why = [lowCov(c.lab.cov) ? `มีเวลาแล็บครบ ${passTxt(c.lab.cov)}` : "", highFast(c.lab.zeroToFour) ? `รับกับออกผลห่างกันไม่ถึง 5 นาที ${passTxt(c.lab.zeroToFour)}` : ""].filter(Boolean).join(" · ");
      quality.push({ title: `${c.label}: ${why}`, desc: "เวลาแล็บอาจสั้นกว่าจริง ทบทวนจุดกดรับสิ่งส่งตรวจใน HiWin" });
    }
  }
  const er = J.clinics.find(c => c.erRetrospective);
  if (er) quality.push({
    title: `ฉุกเฉิน ER: เวลาอาจคีย์ย้อนหลัง${lowCov(er.lab.cov) ? ` · มีเวลาแล็บครบ ${passTxt(er.lab.cov)}` : ""}`,
    desc: "ใช้ NYFlow Link ER หรือ HiwinScan ER วัดเวลารอจริง",
  });
  return { waits, quality };
}
const ruleHTML = r => `<div class="rule ${r.sev || ""}"><div><strong>${r.title}</strong><div class="mut">${r.desc}</div></div>${r.badge ? `<span class="pill ${r.sev === "high" ? "bad" : "warn"}">${r.badge}</span>` : ""}</div>`;

function unitTable(J) {
  const list = J.clinics.filter(x => x.id !== "all"), max = axMax(list.map(c => c.overall.regToRx));
  return `<div class="scroll" tabindex="0" role="region" aria-label="เวลาถึงห้องยาแยกหน่วย"><table class="waits"><thead><tr><th scope="col">จุดบริการ</th><th scope="col">ค่ากลาง</th><th scope="col" class="axc">${axHead(max)}</th><th scope="col">8 ใน 10 ไม่เกิน</th><th scope="col">ถึงห้องยาใน 120 นาที</th><th scope="col" class="l">ช่วงที่รอนานสุด</th></tr></thead><tbody>${list.map(c => {
    const st = c.overall.regToRx, top = longestOf(c), v = { "10100": "opd", c0100: "ncd", "20100": "er" }[c.id];
    return `<tr><th scope="row">${v ? `<a href="#${v}">${c.label}</a>` : c.label}${c.erRetrospective ? ` ${ER_TAG}` : ""}<small>${cnt(c.n)}</small></th><td>${st.med != null ? `<strong>${mins(st.med)}</strong>` : `<span class="mut">${noStat(c.flow.rxTotal)}</span>`}</td><td class="axc">${axis(st, max, { cls: axCls(c) })}</td><td data-l="8 ใน 10 ไม่เกิน">${st.p80 != null ? mins(st.p80) : "—"}</td><td data-l="ถึงห้องยาใน 120 นาที">${c.erRetrospective ? '<span class="mut">ใช้เกณฑ์ ER</span>' : passBar(c.overall.rx120)}</td><td class="l" data-l="ช่วงที่รอนานสุด">${top ? `${top[0]} <strong>${mins(top[1])}</strong>` : "—"}</td></tr>`;
  }).join("")}</tbody></table></div>${AX_KEY}`;
}

// จอทีวี: อ่านจากไกลในไม่กี่วินาที ไม่มีอะไรให้กด
function tvBoard(J, span) {
  const recv = recvOf(), w = worstOf(J), rx = rxWait(J), { waits } = buildRules(J), extra = waits.filter(r => !r.top), one = extra.find(r => w && r.title.startsWith(w[0])) || extra[0];
  const list = J.clinics.filter(x => ["10100", "c0100", "20100"].includes(x.id)), max = axMax(list.map(c => c.overall.regToRx));
  return `<div class="tvb">
    <div class="tv-top">
      <section class="tv-big ${passClsOf(recv)}"><h2>รับยาใน 120 นาที (ทั้ง รพ.)</h2><b class="${recv ? "" : "wait"}">${recvTxt(recv)}</b><p>เป้า ≥80% · ${recv ? `จากสแกน ${cnt(recv.n)}` : recvWhy()}</p></section>
      <section class="tv-big"><h2>รอนานสุด${live ? "วันนี้" : "ใน 7 วัน"}</h2><b class="${w ? "" : "wait"}">${w ? mins(w[2]) : "รอข้อมูล"}</b><p>${w ? `<strong>${w[0]}</strong> ช่วง${w[1]}` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</p></section>
    </div>
    <section class="tv-units"><div class="tv-row tv-h"><span>ค่ากลางถึงห้องยา</span><span></span>${axHead(max)}<span>ใน 120 นาที</span></div>${list.map(c => {
      const st = c.overall.regToRx, s = c.overall.rx120;
      return `<div class="tv-row"><span class="n">${c.label}${c.erRetrospective ? "<small>เวลาอาจคีย์ย้อนหลัง</small>" : ""}</span><b>${st.med != null ? mins(st.med) : noStat(c.flow.rxTotal)}</b>${axis(st, max, { cls: axCls(c) })}<b class="${c.erRetrospective ? "" : rxClsOf(s)}">${c.erRetrospective ? "—" : passTxt(s)}</b></div>`;
    }).join("")}</section>
    <section class="tv-one ${one?.sev || ""}">${one ? one.title : waits.length ? `พบ ${waits.length} จุดที่รอเกินเกณฑ์` : "ยังไม่พบจุดที่รอเกินเกณฑ์ชัดเจน"}</section>
    <p class="tv-foot">${span} · รับบริการ ${cnt(J.clinics.find(x => x.id === "all")?.n ?? null)} · รอที่ห้องยา ${rx.txt} · แท่งอ่อน = 8 ใน 10 ไม่เกิน · เวลารายหน่วยยังไม่รวมรอรับยา</p>
  </div>`;
}

// OPD เลือกดูแยก walk-in กับมาตามนัด (ฝั่งเซิร์ฟเวอร์ส่งเฉพาะจำนวน สัดส่วน และค่าเวลา เพื่อไม่ให้ต้องซ่อนกลุ่มเล็กมากเกินไป)
const TYPES = {
  all: ["ทั้งหมด", ""],
  walkin: ["Walk-in", "คนที่ไม่มีนัดใน HiWin ของวันนั้น ถ้านัดไว้แต่ไม่ได้ลงระบบ จะนับอยู่ในกลุ่มนี้"],
  appt: ["มาตามนัด", "คนที่มีนัดใน HiWin ของวันนั้น ไม่ว่านัดไว้กับคลินิกใด"],
};
const typeSeg = c => c.split
  ? `<div class="type-pick"><div class="seg" id="typeSeg" role="group" aria-label="เลือกประเภทผู้มารับบริการ">${Object.entries(TYPES).map(([id, [t]]) => `<button type="button" data-type="${id}" aria-pressed="${id === visitType}">${t}</button>`).join("")}</div><span class="mut">${TYPES[visitType][1]}</span></div>`
  : '<p class="mut type-pick">ยังแยก Walk-in กับมาตามนัดไม่ได้ เพราะรอบนี้อ่านข้อมูลนัดจาก HiWin ไม่ได้</p>';

/** มุมมองแยกในรูปเดียวกับคลินิก ตารางรอแต่ละช่วงจึงใช้ชุดเดียวกัน */
function typeOf(c, type) {
  const x = c.split[type], n = x.n === 0 ? 0 : -1;
  return {
    id: c.id, label: `${c.label} · ${TYPES[type][0]}`, n: x.n, part: true, erRetrospective: false,
    overall: { regToHx: x.regToHx, hxToDr: x.hxToDr, regToDr: x.regToDr, regToRx: x.regToRx, rx120: x.rx120 },
    lab: { total: n, geFive: x.lab }, xr: { total: n, stats: x.xr }, flow: { rxTotal: n }, bottlenecks: { postLabMed: x.labToDr.med, postLabP80: x.labToDr.p80 },
    routes: [{ id: "lab_only", n, dxAtToDr: x.labToDr }, { id: "xr_only", n, dxAtToDr: x.xrToDr }],
  };
}

function typeView(c, whole) {
  const pass = c.overall.rx120, rx = c.overall.regToRx, top = longestOf(c), none = noStat(c.flow.rxTotal);
  return `
    ${typeSeg(whole)}
    <div class="kpis lead">
      <div class="kpi navy"><span>ช่วงที่รอนานสุด</span><b>${top ? mins(top[1]) : none}</b><small>${top ? `${top[0]} (ค่ากลาง)` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</small></div>
      <div class="kpi ${rxClsOf(pass)}"><span>ถึงห้องยาใน 120 นาที</span><b>${passTxt(pass)}</b><small>OPD ทั้งหมด ${passTxt(whole.overall.rx120)}<br>ยังไม่รวมรอรับยา</small></div>
      <div class="kpi"><span>ลงทะเบียนถึงห้องยา</span><b>${rx.med != null ? mins(rx.med) : none}</b><small>${rx.p80 != null ? `8 ใน 10 ไม่เกิน ${mins(rx.p80)}<br>` : ""}OPD ทั้งหมด ${whole.overall.regToRx.med != null ? mins(whole.overall.regToRx.med) : "—"}</small></div>
      <div class="kpi"><span>${TYPES[visitType][0]}</span><b>${cnt(c.n)}</b><small>OPD ทั้งหมด ${cnt(whole.n)}</small></div>
    </div>
    <div class="card">
      <div class="head"><h2>รอนานที่ช่วงไหน (${c.label})</h2></div>
      ${stepsHTML(c)}
      ${labNote(c)}
      <p class="mut">สองกลุ่มอาจมาคนละช่วงเวลาของวัน ถ้าเวลาต่างกันจึงยังสรุปไม่ได้ว่าเป็นเพราะการนัด · ตารางแยกช่วงเวลาที่มาและ 4 เส้นทาง ดูที่ "ทั้งหมด"</p>
    </div>`;
}

function unitView(c, span) {
  if (c.split && visitType !== "all") return typeView(typeOf(c, visitType), c);
  const pass = c.overall.rx120, over = pass?.over, rx = c.overall.regToRx, top = longestOf(c);
  const b08 = c.bands.find(b => b.id === "before08");

  return `
    ${c.id === "10100" ? typeSeg(c) : ""}
    <div class="kpis lead">
      <div class="kpi navy"><span>ช่วงที่รอนานสุด</span><b>${top ? mins(top[1]) : noStat(c.n)}</b><small>${top ? `${top[0]} (ค่ากลาง)` : span}</small></div>
      <div class="kpi ${rxClsOf(pass)}"><span>ถึงห้องยาใน 120 นาที</span><b>${passTxt(pass)}</b><small>มีใบยา ${f(c.flow.rxTotal)} จาก ${cnt(c.n)}${over > 0 || pass?.bound === 1 ? ` (เกิน 120 นาที ${f(over)})` : ""}<br>ยังไม่รวมรอรับยา</small></div>
      <div class="kpi"><span>ลงทะเบียนถึงห้องยา</span><b>${rx.med != null ? mins(rx.med) : noStat(c.flow.rxTotal)}</b><small>${rx.p80 != null ? `8 ใน 10 ไม่เกิน ${mins(rx.p80)}` : span}</small></div>
      <div class="kpi"><span>คนที่มาก่อน 08:00 น. ถึงห้องยา</span><b>${b08?.regToRx?.med != null ? mins(b08.regToRx.med) : noStat(b08?.n)}</b><small>${b08?.rx120?.pct != null ? `ใน 120 นาที: ${passTxt(b08.rx120)} · ` : ""}มา ${cnt(b08?.n ?? 0)}</small></div>
    </div>

    <div class="card">
      <div class="head"><h2>รอนานที่ช่วงไหน (${c.label})</h2><span class="pill ${lowCov(c.overall.drCov) ? "bad" : "plain"}">มีเวลาพบแพทย์ ${passTxt(c.overall.drCov)}</span></div>
      ${stepsHTML(c)}
      ${labNote(c)}
    </div>


    <div class="two unit-tables">
      <div class="card">
        <div class="head"><h2>แยกตามเวลาที่มาลงทะเบียน</h2></div>
        ${table(
          ["ช่วงลงทะเบียน", "ครั้ง", "ลงทะเบียน→ห้องยา", "ถึงห้องยาใน 120 นาที"],
          c.bands.map(b => [
            `<strong>${BAND_LABEL[b.id]}</strong>`,
            f(b.n),
            fmtStat(b.regToRx, b.n),
            passBar(b.rx120),
          ])
        )}
      </div>
      <div class="card">
        <div class="head"><h2>เปรียบเทียบ 4 เส้นทางบริการ</h2></div>
        ${table(
          ["เส้นทาง", "ครั้ง", "ซักประวัติ→แพทย์", "ลงทะเบียน→แพทย์", "หลังผล→แพทย์"],
          c.routes.map(r => [
            `<strong>${ROUTE_LABEL[r.id]}</strong>`,
            f(r.n),
            fmtStat(r.hxToDr, r.n),
            fmtStat(r.regToDr, r.n),
            fmtStat(r.dxAtToDr, r.id === "no_dx" ? 0 : r.n),
          ])
        )}
      </div>
    </div>`;
}

let D = null, SCAN = null, live = true, view = "hosp", flowClinic = "10100", flowMode = "stations", visitType = "all", offline = false, scanLost = false;

function readHash() {
  const h = (location.hash || "").replace(/^#/, "");
  return Object.hasOwn(VIEWS, h) ? h : "hosp";
}

function syncNav(J) {
  const [title, sub] = VIEWS[view] || VIEWS.hosp;
  $("pageTitle").textContent = title;
  $("pageSub").textContent = sub;
  document.querySelectorAll(".sidebar a[data-view]").forEach(a => {
    a.setAttribute("aria-current", a.dataset.view === view ? "page" : "false");
  });
  const opd = J?.clinics?.find(x => x.id === "10100");
  const ncd = J?.clinics?.find(x => x.id === "c0100");
  const tagOpd = $("tagOpd"), tagNcd = $("tagNcd");
  const setTag = (el, pass) => {
    if (!el) return;
    const cls = rxClsOf(pass);
    el.textContent = pass?.pct != null ? passTxt(pass) : "";
    el.className = "sb-tag" + (cls === "bad" ? " warn" : "");
    el.title = pass?.pct != null ? "สัดส่วนถึงห้องยาภายใน 120 นาที (ยังไม่รวมรอรับยา)" : "";
  };
  setTag(tagOpd, opd?.overall?.rx120);
  setTag(tagNcd, ncd?.overall?.rx120);
}

function draw() {
  const J = live ? D?.today : D?.week;
  const tv = document.body.classList.contains("tv");
  document.body.classList.toggle("tv-board", tv);
  syncNav(J);
  if (tv) $("pageTitle").textContent = `เวลารอทั้ง รพ. · ${live ? "วันนี้" : "7 วันที่ผ่านมา"}`;
  if (!J) {
    $("view").innerHTML = '<div class="card"><h2>ยังไม่มีข้อมูลเส้นทางผู้ป่วย</h2><p class="mut">ระบบจะแสดงผลอัตโนมัติเมื่อดึงยอดรวมรอบถัดไปสำเร็จ (หรือลองสลับดูช่วง 7 วันที่ผ่านมา)</p></div>';
    return;
  }
  const span = live ? `วันที่ ${dFull(J.from)}` : `${dFull(J.from)} ถึง ${dFull(J.until)}`;
  const caps = J.capabilities || {};
  const all = J.clinics.find(x => x.id === "all") || J.clinics[0];
  const opd = J.clinics.find(x => x.id === "10100");
  const ncd = J.clinics.find(x => x.id === "c0100");
  const er = J.clinics.find(x => x.id === "20100");

  const capBanner = !caps.hasTimeCols
    ? '<div class="msg warn"><strong>โหมดสิทธิ์พื้นฐาน (v1.1.0):</strong> บัญชีฐานข้อมูลยังไม่ได้เพิ่มสิทธิ์คอลัมน์ <code>ovst.nrxtime/drxtime</code> และ <code>lbbk.senddate/sendtime/srvdate/srvtime/approvedate</code> จึงแสดงเส้นทางและเวลาจาก <code>ovstdr.srvdttm</code> ก่อน เมื่อ IT รันเพิ่มสิทธิ์ 4 บรรทัดระบบจะปลดล็อกครบอัตโนมัติ</div>'
    : "";

  let html = "";

  if (tv) {
    html = tvBoard(J, span);
  } else if (view === "hosp") {
    const recv = recvOf(), worst = worstOf(J), rx = rxWait(J), { waits, quality } = buildRules(J);
    html = `
      ${capBanner}
      <div class="kpis lead">
        <div class="kpi navy"><span>รอนานสุด${live ? "วันนี้" : "ใน 7 วัน"}</span><b>${worst ? mins(worst[2]) : "รอข้อมูล"}</b><small>${worst ? `<strong>${worst[0]}</strong> ช่วง${worst[1]} (ค่ากลาง)` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</small></div>
        <div class="kpi ${passClsOf(recv)}"><span>รับยาใน 120 นาที (ทั้ง รพ.)</span><b>${recvTxt(recv)}</b><small>เป้า ≥80% · ${recv ? `สแกนรับยา ${cnt(recv.n)}${recvTime(recv) ? `<br>${recvTime(recv)}` : ""}` : recvWhy()}</small></div>
        <div class="kpi"><span>รอที่ห้องยา (พิมพ์ใบยา → รับยา)</span><b>${rx.txt}</b><small>${rx.sub}</small></div>
        <div class="kpi"><span>รับบริการทั้งหมด</span><b>${cnt(all.n)}</b><small>${span}</small></div>
      </div>
      <div class="card">
        <div class="head"><h2>ลงทะเบียนถึงห้องยา แยกหน่วย</h2><span class="mut">ยังไม่รวมรอรับยา เวลาจริงจะนานกว่านี้</span></div>
        ${unitTable(J)}
        <p class="mut">"รอนานสุด" เทียบเฉพาะ OPD, NCD และห้องยา เพราะเวลา ER อาจคีย์ย้อนหลัง และหน่วยอื่นรวมไตเทียมที่อยู่นานเพราะการรักษา</p>
      </div>
      <div class="card">
        <div class="head"><h2>จุดที่รอนาน</h2><span class="pill ${waits.some(r => r.sev === "high") ? "bad" : waits.length ? "warn" : "plain"}">${waits.length ? `พบ ${waits.length} จุด` : "ไม่พบ"}</span></div>
        <div class="rules">${waits.length ? waits.map(ruleHTML).join("") : '<div class="mut">ยังไม่พบจุดที่เกินเกณฑ์ชัดเจน หรือข้อมูลยังไม่ครบ 5 ครั้ง</div>'}</div>
        <p class="mut">${LIMIT_TXT}</p>
      </div>
      ${quality.length ? `<div class="card">
        <div class="head"><h2>คุณภาพข้อมูล</h2><a href="#audit">ดูทั้งหมด</a></div>
        <p class="mut">ไม่ใช่เรื่องคนไข้รอนาน แต่ทำให้บางตัวเลขเชื่อได้ไม่เต็มที่</p>
        <div class="rules">${quality.map(ruleHTML).join("")}</div>
      </div>` : ""}`;
  } else if (view === "opd" && opd) {
    html = capBanner + unitView(opd, span);
  } else if (view === "ncd" && ncd) {
    html = capBanner + unitView(ncd, span);
  } else if (view === "er" && er) {
    const out = er.flow.outcomes || {};
    html = `
      ${ER_NOTE}
      <div class="kpis">
        <div class="kpi teal"><span>รับบริการ ER (${live ? "วันนี้" : "7 วัน"})</span><b>${f(er.n)} ครั้ง</b><small>${span}</small></div>
        <div class="kpi"><span>กลับบ้าน (ovstost=1)</span><b>${f(out.home ?? 0)} ครั้ง</b><small>${p(out.home ?? 0, er.n)}</small></div>
        <div class="kpi"><span>นอน รพ. (ovstost=4)</span><b>${f(out.admit ?? 0)} ครั้ง</b><small>${p(out.admit ?? 0, er.n)}</small></div>
        <div class="kpi"><span>ส่งต่อ (ovstost=3)</span><b>${f(out.refer ?? 0)} ครั้ง</b><small>${p(out.refer ?? 0, er.n)}</small></div>
      </div>
      <div class="card">
        <div class="head"><h2>เวลาใน ER จาก HiWin</h2>${ER_TAG}</div>
        ${stepsHTML(er)}
      </div>
      <div class="card">
        <div class="head"><h2>4 เส้นทางบริการใน ER</h2></div>
        ${table(
          ["เส้นทาง", "ครั้ง", "สัดส่วน", "พิมพ์ใบยาเข้าห้องยา"],
          er.routes.map(r => [`<strong>${ROUTE_LABEL[r.id]}</strong>`, f(r.n), p(r.n, er.n), f(r.rxN)])
        )}
      </div>
      <div class="card">
        <div class="head"><h2>แยกสูตรตัวชี้วัด ER (ห้ามนำมาปนกัน)</h2><span class="pill">ESI · ED LOS · 20-70-30</span></div>
        ${table(
          ["สูตร ER", "จุดเริ่ม → จุดจบ", "แหล่งข้อมูล"],
          [
            ["<strong>ESI Time-to-Doctor</strong>", "มาถึง → คัดกรอง/พบแพทย์ (L1 ≤4, L2 ≤10, L3 ≤30 นาที)", "NYFlow Link / HiwinScan ER"],
            ["<strong>ED LOS (ovstost)</strong>", "ลงทะเบียน → จำหน่าย (Admit / Refer / กลับบ้าน ≤240 นาที)", "HiWin <code>ovst</code> + <code>ovstost</code>"],
            ["<strong>20-70-30 (K-Chart)</strong>", "มาถึง→เข้า ER (20) · เข้า ER→สั่งยา/Admit (70) · สั่งยา→ห้องยา/ส่งต่อ (30)", "แยกเฉพาะเทียบ K-Chart"],
            ["<strong>20-70-30 (สธ. 2570)</strong>", "มาถึง→แพทย์ (20) · แพทย์→ผล Lab/XR ครบ (70) · ผลครบ→ออก ER (30)", "แยกเฉพาะนโยบาย สธ. 2570"],
          ]
        )}
      </div>`;
  } else if (view === "support") {
    const rx = rxWait(J), recv = recvOf();
    html = `
      ${capBanner}
      <div class="card">
        <div class="head"><h2>รอที่ห้องยา${live ? "วันนี้" : " 7 วันที่ผ่านมา"}</h2><a href="/details">ดูสแกนย้อนหลัง</a></div>
        <div class="kpis pair">
          <div class="kpi"><span>พิมพ์ใบยา → รับยา</span><b>${rx.txt}</b><small>${rx.sub}</small></div>
          <div class="kpi ${passClsOf(recv)}"><span>ลงทะเบียนถึงรับยาใน 120 นาที</span><b>${recvTxt(recv)}</b><small>เป้า ≥80% · ${recv ? `สแกนรับยา ${cnt(recv.n)}` : recvWhy()}</small></div>
        </div>
        ${scanIssue()?.[2] ? `<p class="mut">${scanIssue()[2]}</p>` : ""}
      </div>
      <div class="card">
        <div class="head"><h2>เวลาห้องแล็บและเอกซเรย์ แยกตามคลินิก</h2></div>
        <p class="mut">"ไม่ถึง 5 นาที" อาจเกิดจากกดรับพร้อมออกผล จึงแยกออก ไม่ให้เวลาแล็บดูสั้นกว่าจริง</p>
        ${table(
          ["คลินิก", "แล็บทั้งหมด", "มีเวลาแล็บครบ", "ไม่ถึง 5 นาที", "เวลาตรวจแล็บ (5 นาทีขึ้นไป)", "เวลาเอกซเรย์"],
          J.clinics.filter(x => x.id !== "all").map(x => {
            return [
              unitName(x),
              f(x.lab.total),
              covBadge(x.lab.cov),
              fastTxt(x.lab.zeroToFour),
              fmtStat(x.lab.geFive, x.lab.total),
              fmtStat(x.xr.stats, x.xr.total),
            ];
          })
        )}
      </div>`;
  } else if (view === "flow") {
    const fc = J.clinics.find(x => x.id === flowClinic) || opd;
    const busy = fc.heatmap.filter(x => x.n !== 0).map(x => x.h), h0 = Math.min(6, ...busy), h1 = Math.max(20, ...busy); // ชั่วโมงที่มีคนต้องเห็นครบ
    const hours = fc.heatmap.filter(x => x.h >= h0 && x.h <= h1), hh = h => String(h).padStart(2, "0") + ":00";
    html = `
      ${capBanner}
      <div class="head" style="margin-bottom:12px">
        <div class="seg" id="flowClinSeg">${J.clinics.filter(x => x.id !== "all").map(x => `<button type="button" data-clin="${x.id}" aria-pressed="${x.id === fc.id}">${x.label}</button>`).join("")}</div>
        <div class="seg" id="flowModeSeg">
          <button type="button" data-mode="stations" aria-pressed="${flowMode === "stations"}">ผังจุดบริการ รพ.</button>
          <button type="button" data-mode="sankey" aria-pressed="${flowMode === "sankey"}">Sankey 4 เส้นทาง</button>
        </div>
      </div>
      ${fc.erRetrospective ? ER_NOTE : ""}
      <div class="card">
        <div class="head"><h2>${flowMode === "stations" ? `ผังจุดบริการ รพ. (${fc.label})` : `เส้นทางการไหล Sankey (${fc.label})`}</h2><span class="pill">${flowMode === "stations" ? fc.erRetrospective ? "ไม่ตัดสินสีสำหรับ ER" : "กรอบแดง = จุดติดตาม" : "นับตามขั้นที่มีบันทึกจริง"}</span></div>
        ${flowMode === "stations" ? `${drawStations(fc)}${fc.erRetrospective ? "" : `<p class="mut">${LIMIT_TXT}</p>`}` : drawSankey(fc)}
      </div>
      <div class="card">
        <div class="head"><h2>รายชั่วโมงที่มาลงทะเบียน ${hh(h0)}–${hh(h1)} น. (${fc.label})</h2><small class="mut">${fc.bottlenecks?.peakHour != null ? `มามากสุด ${hh(fc.bottlenecks.peakHour)} น. (${cnt(fc.bottlenecks.peakN)})` : ""}</small></div>
        <p class="mut">เวลาในช่อง = ค่ากลางถึงห้องยา ยังไม่รวมรอรับยา${fc.erRetrospective ? " · ไม่ให้สี เพราะเวลา ER อาจคีย์ย้อนหลัง" : " · เขียว &lt;75 · เหลือง 75–120 · แดง &gt;120 นาที"}</p>
        <div class="hm-grid">
          ${hours.map(x => `<div class="hm-cell ${heatLevel(fc.erRetrospective ? null : x.regToRx.med)}"><div>${hh(x.h)} น.</div><b>${cnt(x.n)}</b><small>${fmtCompact(x.regToRx, x.n)}</small></div>`).join("")}
        </div>
      </div>`;
  } else if (view === "audit") {
    html = `
      ${capBanner}
      <div class="card">
        <div class="head"><h2>ตรวจสอบคุณภาพข้อมูลทุกกลุ่มคลินิก (Data Audit)</h2><span class="pill plain">⚠ = ความครบต่ำกว่า 80%</span></div>
        ${table(
          ["กลุ่มคลินิก", "ครั้ง", "ซักประวัติครบ", "พบแพทย์ครบ", "มีเวลาแล็บครบ", "แล็บไม่ถึง 5 นาที", "เอกซเรย์ครบ"],
          J.clinics.filter(x => x.id !== "all").map(x => [
            unitName(x),
            f(x.n),
            covBadge(x.overall.hxCov),
            covBadge(x.overall.drCov),
            covBadge(x.lab.cov),
            fastTxt(x.lab.zeroToFour),
            covBadge(x.xr.cov),
          ])
        )}
      </div>
      <div class="card">
        <div class="head"><h2>สถานะสิทธิ์ฐานข้อมูลและหลักความเป็นส่วนตัว</h2><span class="pill ${caps.hasTimeCols ? "good" : "warn"}">${caps.hasTimeCols ? "สิทธิ์ครบเต็มรูปแบบ" : "โหมดสิทธิ์พื้นฐาน v1.1.0"}</span></div>
        <p class="mut">• คอลัมน์เวลาซักประวัติ/พบแพทย์ (<code>ovst.nrxtime/drxtime</code>): <strong>${caps.hasTimeCols ? "พร้อมใช้งาน" : "รอ IT เพิ่มสิทธิ์ 4 บรรทัด"}</strong><br>
        • วันที่/เวลาห้องแล็บ (<code>lbbk</code>) และคำขอเอกซเรย์ (<code>xryrqt.rqttime</code>): <strong>${caps.hasLabDates && caps.hasXrReq ? "พร้อมใช้งาน" : "รอ IT เพิ่มสิทธิ์"}</strong><br>
        • มาตรฐานความปลอดภัย: Zero-PII (ไม่มี HN/VN/ชื่อบุคคล) · ซ่อนกลุ่มเล็ก &lt;5 และซ่อนหรือปัดยอดอื่น ("ซ่อน", "ราว") ที่ใช้ลบย้อนหากลุ่มเล็กได้ · ใช้เฉพาะค่ากลาง · P25–P75 · P80</p>
      </div>`;
  }

  $("view").innerHTML = html;

  const clinSeg = $("flowClinSeg");
  if (clinSeg) {
    clinSeg.querySelectorAll("button[data-clin]").forEach(btn => {
      btn.addEventListener("click", () => { flowClinic = btn.dataset.clin; draw(); });
    });
  }
  $("typeSeg")?.querySelectorAll("button[data-type]").forEach(btn => {
    btn.addEventListener("click", () => {
      visitType = btn.dataset.type;
      draw();
      $("typeSeg")?.querySelector('[aria-pressed="true"]')?.focus(); // วาดใหม่แล้วแป้นพิมพ์ต้องอยู่ที่เดิม
    });
  });
  const modeSeg = $("flowModeSeg");
  if (modeSeg) {
    modeSeg.querySelectorAll("button[data-mode]").forEach(btn => {
      btn.addEventListener("click", () => { flowMode = btn.dataset.mode; draw(); });
    });
  }
}

function banner() {
  const s = D?.status, m = [];
  if (offline) m.push(["bad", "ติดต่อเครื่องกลาง NYFlow Insight ไม่ได้"]);
  else if (s?.error) m.push(["bad", "ดึงข้อมูลจากฐานสำรองไม่สำเร็จ ระบบจะลองใหม่เอง"]);
  else if (s?.stale) m.push(["warn", "ข้อมูลล่าช้ากว่าปกติ ตัวเลขอาจไม่ใช่ปัจจุบัน"]);
  if (!offline && scanBroken()) m.push(["warn", scanIssue().slice(1).join(" · ")]);
  $("alert").innerHTML = m.map(([c, t]) => `<div class="msg ${c}">${t}</div>`).join("");
  $("meta").textContent = s?.fetchedAt ? `อัปเดต ${when(s.fetchedAt)}` : "";
}

async function load() {
  try {
    const [jRes, dRes] = await Promise.all([
      fetch("/api/journey", { cache: "no-store" }),
      fetch("/api/data", { cache: "no-store" }).catch(() => null),
    ]);
    if (!jRes.ok) throw new Error(jRes.status);
    D = await jRes.json();
    // โหลดสแกนไม่ได้ต้องไม่ใช้เลขเก่าต่อ และต้องไม่บอกว่ายังไม่ได้เปิดสแกน
    SCAN = dRes?.ok ? (await dRes.json().catch(() => null))?.scan || null : null;
    scanLost = !SCAN;
    offline = false;
  } catch {
    offline = true;
  }
  banner();
  draw();
}

document.querySelectorAll(".sidebar a[data-view]").forEach(a => {
  a.addEventListener("click", e => {
    e.preventDefault();
    const next = a.dataset.view;
    if (Object.hasOwn(VIEWS, next)) {
      view = next;
      history.replaceState(null, "", `#${next}`);
      window.nyflowShell?.setNav(false);
      draw();
    }
  });
});

window.addEventListener("hashchange", () => {
  view = readHash();
  draw();
});

$("tToday").addEventListener("click", () => {
  live = true;
  $("tToday").setAttribute("aria-pressed", "true");
  $("tWeek").setAttribute("aria-pressed", "false");
  draw();
});
$("tWeek").addEventListener("click", () => {
  live = false;
  $("tToday").setAttribute("aria-pressed", "false");
  $("tWeek").setAttribute("aria-pressed", "true");
  draw();
});

$("tvBtn")?.addEventListener("click", draw); // shell.js สลับ class ก่อนแล้ว

view = readHash();
load();
setInterval(load, 60000);
})();
