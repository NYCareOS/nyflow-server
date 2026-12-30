(() => {
const $ = i => document.getElementById(i);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const f = n => n === null || n === undefined ? "—" : n === -3 ? "0–4" : n === -2 ? "ซ่อน" : n < 0 ? "&lt;5" : n.toLocaleString("en-US");
const mins = n => n === null || n === undefined ? "—" : `${f(n)} นาที`;
const fewTag = st => st?.few && st?.n > 0 ? ` <span class="pill warn" title="กลุ่มตัวอย่างน้อยกว่า 10 ครั้ง ค่ากลางและ P80 แกว่งง่าย">ข้อมูลน้อย (n=${f(st.n)})</span>` : "";
let rough = false; // ยอดของช่วงที่ยังไม่จบปัดทีละ 5 (จาก server หรือรายงานของช่วงนั้น) เพราะเอาเลขหลายเวลามาลบกันแล้วย้อนหากลุ่ม 1-4 ครั้งได้
const by5 = n => n > 0 ? Math.max(5, 5 * Math.round(n / 5)) : n;
// "อย่างน้อย" ปัดลง "ไม่เกิน" ปัดขึ้น ข้อความจึงยังจริงเสมอ
const roughPct = x => x.bound === 1 ? `≥${5 * Math.floor(x.pct / 5)}%` : x.bound === -1 ? `≤${5 * Math.ceil(x.pct / 5)}%` : !x.bound && x.pct % 100 === 0 ? `${x.pct}%` : `ราว ${Math.min(95, by5(x.pct || 1))}%`;
const cnt = n => n === null || n === undefined || n === -2 ? f(n) : rough && n > 0 ? `ราว ${f(by5(n))} ครั้ง` : `${f(n)} ครั้ง`;
const p = (a, b) => b === -3 ? "—" : a === -3 && b > 0 ? "น้อย" : a === null || b === null || a < 0 || b < 0 ? "ซ่อน" : b && a && rough ? `ราว ${Math.min(100, by5(100 * a / b || 1))}%` : b ? Math.round(100 * a / b) + "%" : "—";
// สัดส่วน { pct, bound, hid }: bound 1 = อย่างน้อย, -1 = ไม่เกิน, 2 = ประมาณ (ปัดทีละ 5), hid = มีข้อมูลแต่ซ่อนเพราะย้อนหากลุ่ม 1-4 ครั้งได้
const passTxt = x => x?.hid ? "ซ่อน" : x?.pct == null ? "—" : rough ? roughPct(x) : `${{ 1: "≥", "-1": "≤", 2: "ราว " }[x.bound] || ""}${x.pct}%`;
const lowCov = x => x?.pct != null && x.bound !== 1 && x.pct < 80; // แน่ใจว่าต่ำกว่าเกณฑ์
const highFast = x => x?.pct != null && x.bound !== -1 && x.pct >= 40;
const fastTxt = x => highFast(x) ? `<span class="pill warn">${passTxt(x)}</span>` : passTxt(x);
// ให้สีเฉพาะเมื่อขอบเขตที่รู้พอจะตัดสินได้ เช่น "≥43%" อาจดีหรือแย่ก็ได้
const passClsOf = x => x?.pct == null ? "" : x.bound === 1 ? (x.pct >= 80 ? "good" : "") : x.bound < 0 ? (x.pct < 50 ? "bad" : "") : x.bound === 2 && [50, 80].includes(x.pct) ? "" : x.pct >= 80 ? "good" : x.pct < 50 ? "bad" : "warn";
// เกณฑ์ 120 นาทีนับถึงรับยา แต่ HiWin รู้แค่เวลาถึงห้องยา ต่ำกว่าเป้าตรงนี้จึงแน่นอน ส่วนที่ถึงเป้ายังบอกไม่ได้ว่าผ่าน เลยไม่ให้สีเขียว
const rxClsOf = x => { const c = passClsOf(x); return c === "good" ? "" : c; };
const passCol = x => ({ warn: "#b45309", bad: "#9f1f17" })[rxClsOf(x)] || "#94a3b8";
const passBar = x => x?.pct == null ? `<span class="mut">${passTxt(x)}</span>` : `<span class="bar-wrap"><span class="bar-bg goal"><span class="bar-fill" style="width:${Math.min(100, x.pct)}%;background:${passCol(x)}"></span></span><b>${passTxt(x)}</b></span>`;

// เวลารับยาจริงจากคนที่สแกนที่ห้องยา มีเฉพาะยอดทั้ง รพ. แยกจุดบริการไม่ได้
// ผลสแกนของสัปดาห์อาจเก็บช้ากว่ายอดจาก HiWin (รอจับคู่ให้ครบ) ช่วงนั้นห้ามเอาของสัปดาห์ก่อนมาแสดงแทน
const activeScan = () => (scope === "custom" ? CUSTOM_SCAN : SCAN);
const scanLate = () => scope === "week" && Boolean(SCAN?.receive) && SCAN.week?.from !== D?.week?.from;
const recvOf = () => {
  const s = activeScan();
  if (scope === "custom") return s?.receive?.week || null;
  return scanLate() ? null : s?.receive?.[scope === "today" ? "today" : "week"] || null;
};
// บอกสาเหตุให้ตรง: โหลดไม่ได้ / ตัวรับขัดข้อง / ยังไม่เปิด / ยังสแกนไม่พอ เป็นคนละเรื่องและแก้คนละคน
function scanIssue() {
  const s = activeScan();
  if (scanLost) return ["โหลดไม่ได้", "โหลดข้อมูลสแกนไม่ได้", "ระบบจะลองใหม่เองทุก 1 นาที ถ้าไม่หายให้แจ้ง IT"];
  if (!s) return ["รอสแกน", "กำลังรอข้อมูลสแกน", ""];
  if (s.state === "error") return ["ขัดข้อง", "ตัวรับสแกนไม่ทำงาน", "แจ้ง IT ให้ตรวจตัวรับสแกน"];
  if (s.state === "degraded") return ["ขัดข้อง", "จับคู่สแกนกับ HiWin ไม่ได้", "ระบบจะลองใหม่เอง ถ้าไม่หายให้แจ้ง IT"];
  if (s.state === "off" || !s.rooms?.includes("pharmacy")) return ["รอสแกน", "ยังไม่ได้เปิดสแกนที่ห้องยา", ""];
  return null;
}
const scanBroken = () => scanLost || ["error", "degraded"].includes(activeScan()?.state);
const recvTxt = r => r ? passTxt(r) : scanIssue()?.[0] || "รอสแกน";
const recvWhy = () => scanIssue()?.[1] || (scanLate() ? "ผลสแกนของสัปดาห์นี้ยังรอจับคู่ให้ครบ" : "") || "ยังไม่มีวันที่สแกนรับยาครบ 5 ครั้ง";
const recvTime = r => [["ค่ากลาง", r.med], ["8 ใน 10 ไม่เกิน", r.p80]].filter(x => x[1] != null).map(([k, v]) => `${k} ${mins(v)}`).join(" · ");

// รอที่ห้องยา: พิมพ์ใบยาถึงสแกนรับยา ค่ากลางของหลายวันเอามารวมกันไม่ได้ จึงบอกเป็นช่วงรายวัน
function rxWait(J) {
  const s = (activeScan()?.days || []).filter(x => x.day >= J.from && x.day <= J.until).map(x => x.pharmacy).filter(x => x?.med != null);
  if (!s.length) return { txt: scanIssue()?.[0] || "รอสแกน", sub: recvWhy(), med: null };
  if (J.from === J.until) return { txt: mins(s[0].med), sub: `8 ใน 10 ไม่เกิน ${mins(s[0].p80)} · สแกน ${cnt(s[0].n)}`, med: s[0].med };
  const m = s.map(x => x.med), lo = Math.min(...m), hi = Math.max(...m);
  return { txt: lo === hi ? mins(lo) : `${f(lo)}–${mins(hi)}`, sub: `ค่ากลางรายวัน จาก ${s.length} วันที่สแกนพอ`, med: null };
}

// เกณฑ์ (นาที) ที่ทำให้ขึ้น "จุดติดตาม" ใช้ค่าชุดนี้ทั้งการตัดสินและข้อความบนจอ
const LIMIT = { hxToDr: 50, regToDr: 90, lab: 45, postLab: 25 };
const LIMIT_TXT = `ขึ้น "จุดติดตาม" เมื่อค่ากลางถึงเกณฑ์: ซักประวัติถึงแพทย์ตรวจเสร็จ ${LIMIT.hxToDr} นาที · ลงทะเบียนถึงแพทย์ตรวจเสร็จ ${LIMIT.regToDr} นาที · ตรวจแล็บ ${LIMIT.lab} นาที · หลังผลแล็บถึงแพทย์ตรวจเสร็จ ${LIMIT.postLab} นาที`;

// ตัดสินว่ารอนานเฉพาะ OPD กับ NCD: ER เวลาอาจรวมเวลาตรวจรักษา ไตเทียมอยู่นานเพราะการรักษา หน่วยอื่นยังไม่มีเกณฑ์ของตัวเอง
const calm = c => !["10100", "c0100"].includes(c.id);
const ranked = c => !c.erRetrospective && !["z0200", "other"].includes(c.id); // หน่วยที่บอกได้ว่าช่วงใดรอนานสุด

function bnFlags(c) {
  if (calm(c)) return { stepHot: false, sumHot: false, drHot: false, labSlow: false, postLabSlow: false, labHot: false, labCause: "" };
  const stepHot = (c.overall.hxToDr.med ?? 0) >= LIMIT.hxToDr, sumHot = (c.overall.regToDr.med ?? 0) >= LIMIT.regToDr, drHot = stepHot || sumHot;
  const labSlow = (c.lab.geFive.med ?? 0) >= LIMIT.lab;
  const postLabSlow = (c.bottlenecks?.postLabMed ?? 0) >= LIMIT.postLab;
  const labHot = labSlow || postLabSlow;
  const labCause = postLabSlow && !labSlow ? "หลังผลถึงแพทย์ตรวจเสร็จ" : labSlow && postLabSlow ? "แล็บ + หลังผล" : labSlow ? "ตรวจแล็บนาน" : "";
  return { stepHot, sumHot, drHot, labSlow, postLabSlow, labHot, labCause };
}

const ER_TAG = '<span class="pill warn">อาจรวมเวลาตรวจรักษา</span>';
const ER_TIME_WARNING = "เวลา ER อ้างอิงจากเวลาที่บันทึกใน HiWin ซึ่งอาจรวมระยะเวลาตรวจรักษาและการบันทึกย้อนหลัง จึงไม่ควรใช้ประเมินระยะเวลารอพบแพทย์โดยตรง";
const NOT_YET = '<span class="pill warn">ยังวัดไม่ได้</span>';
const ER_NOTE = `<div class="msg warn">${ER_TIME_WARNING}</div>`;
// เวลานี้ของ ER ยังไม่ยืนยันว่าใครเป็นผู้บันทึก จึงห้ามเรียกว่าเวลาของแพทย์
const finName = c => c?.erRetrospective ? "บันทึกตรวจเสร็จ" : "แพทย์ตรวจเสร็จ";
// ผลสัปดาห์ที่เผยแพร่ก่อนมีช่องนี้ไม่ถูกคิดใหม่ จึงไม่มีจำนวนให้แสดง
const drRecordHTML = c => c.drRecord ? `<p><strong>บันทึกของแพทย์ใน HiWin:</strong> มี ${cnt(c.drRecord.yes)} · ไม่มี ${cnt(c.drRecord.no)}<br><span class="mut">นับเฉพาะบันทึกในวันที่ลงทะเบียน กลุ่มที่ไม่มีบันทึกยังไม่ทราบว่าใครเป็นผู้บันทึกเวลา "ตรวจเสร็จ"</span></p>` : "";
const STAMP_COLS = [["dr", "ตรงกับแพทย์"], ["nr", "ตรงกับพยาบาล"], ["both", "ตรงทั้งคู่"], ["neither", "ไม่ตรงกับใคร"], ["noTime", "ไม่มีเวลาตรวจเสร็จ"]];
const ESI_LABEL = { "ESI-1": "ESI 1 (แดง)", "ESI-2": "ESI 2 (ส้ม)", "ESI-3": "ESI 3 (เหลือง)", "ESI-4": "ESI 4 (เขียว)", "ESI-5": "ESI 5 (ขาว)", unassigned: "ยังไม่ระบุระดับ" };
const DISP_LABEL = { discharge: "กลับบ้าน", admit: "นอน รพ.", refer: "ส่งต่อ", opd: "ส่งต่อ OPD", lwbs: "ออกก่อนตรวจ (LWBS)", dead: "เสียชีวิต", other: "อื่น ๆ", open: "ยังอยู่ใน ER" };
const DELAY_LABEL = { wait_doctor: "รอแพทย์ตรวจ", wait_lab_xray: "รอผลแล็บ/เอกซเรย์", wait_observe: "รอสังเกตอาการ", wait_bed: "รอเตียง/หอผู้ป่วย", wait_refer_accept: "รอปรึกษาแพทย์รับ Refer", wait_refer: "รอประสานงาน/รถ Refer", wait_pharmacy: "รอรับยา", wait_relative: "รอญาติ/รับกลับ", forgot_depart: "ลืมกดจำหน่าย", other: "อื่น ๆ" };

function erLinkOf() {
  if (scope === "custom") return CUSTOM?.erLink || null;
  return D?.erLink?.[scope === "today" ? "today" : "week"] || null;
}

function linkCnt(n, rounded) {
  if (n === null || n === undefined || n === -2) return f(n);
  if (n === -3) return "0–4 ราย";
  if (n < 0) return "&lt;5 ราย";
  return rounded && n > 0 ? `ราว ${f(by5(n))} ราย` : `${f(n)} ราย`;
}

function linkTimingSummary(st, isFull, rounded) {
  if (!st || st.med == null) {
    const why = st?.n === 0 ? "ยังไม่มีข้อมูล" : st?.n === -3 ? "มีไม่ถึง 5 ราย หรือยังไม่มี" : "ยังไม่ครบ 5 ราย (ซ่อนค่ากลาง)";
    return { main: "—", sub: why };
  }
  const bits = [`8 ใน 10 ไม่เกิน ${mins(st.p80)}`, `ช่วงกลาง ${f(st.p25)}–${f(st.p75)} นาที`, `วัดได้ ${linkCnt(st.n, rounded)}`];
  return { main: `${mins(st.med)}${isFull ? fewTag(st) : ""}`, sub: bits.join(" · ") };
}

// Link เป็นยอดหลักของหน้า ER เมื่ออ่านได้และมีเคสพอให้ดู (-1, -3 = ไม่ถึง 5 ราย) นอกนั้นใช้ยอด HiWin เป็นหลักไปก่อน
const linkMain = el => Boolean(el?.on && el.ok) && (el.counts?.total > 0 || el.counts?.total === -2);

/**
 * สาเหตุที่อยู่เกิน 2 ชม. เป็นแถบเรียงมากไปน้อย "อื่น ๆ" อยู่ท้ายเสมอเพราะไม่ใช่สาเหตุที่แก้ได้
 * เรียงและวัดความยาวจากเลขที่แสดงเท่านั้น จำนวนที่ซ่อนหรือไม่ถึง 5 ไม่มีแถบ เพื่อไม่ให้ลำดับกับความยาวบอกใบ้
 */
function delayBars(el, rd) {
  const over = el.los?.over2h, list = (el.delayReasons || []).filter(x => rd ? x.n > 0 || x.n === -2 : x.n !== 0);
  if (over === 0) return "";
  const shown = x => Math.max(0, rd ? by5(x.n) : x.n), max = Math.max(1, ...list.map(shown));
  list.sort((a, b) => (a.id === "other") - (b.id === "other") || shown(b) - shown(a));
  const none = rd ? "ยังไม่มีสาเหตุใดถึง 5 ราย" : "ยังไม่มีเคสที่บันทึกสาเหตุ";
  return `<section class="why"><h3>สาเหตุที่อยู่เกิน 2 ชม.</h3>
    <p class="mut">นับเฉพาะเคสที่จำหน่ายแล้ว (${linkCnt(over, rd)}) ${scope === "today" ? "เคสที่ยังค้างอยู่ไม่รวมในแถบนี้" : "บางเคสอาจไม่ได้บันทึกสาเหตุ"}${rd && list.length ? " · สาเหตุที่ไม่ถึง 5 รายไม่แสดง" : ""}</p>
    ${list.length ? `<ul>${list.map(x => `<li${x.id === "other" ? ' class="oth"' : ""}><span>${DELAY_LABEL[x.id] || esc(x.id)}</span><span class="why-bar" aria-hidden="true">${shown(x) ? `<i style="width:${Math.round(100 * shown(x) / max)}%"></i>` : ""}</span><strong>${linkCnt(x.n, rd)}</strong></li>`).join("")}</ul>` : `<p>${none}</p>`}</section>`;
}

/** ยอด HiWin ย่อเป็นบรรทัดเทียบ พร้อมเหตุผลที่เลขไม่เท่ากับ Link */
function hiwinLine(er) {
  const out = er.flow.outcomes || {};
  return `<p class="er-cmp"><strong>เทียบกับ HiWin:</strong> ลงทะเบียน ER ${cnt(er.n)} (กลับบ้าน ${cnt(out.home ?? 0)} · นอน รพ. ${cnt(out.admit ?? 0)} · ส่งต่อ ${cnt(out.refer ?? 0)})<br><span class="mut">เลขไม่เท่ากันได้ เพราะ HiWin นับการลงทะเบียน ส่วน Link นับเคสที่แตะบัตรหรือคัดกรอง รวมเคสที่ OPD ส่งเข้า ER หน้านี้ใช้ยอด Link เป็นหลัก ห้ามนำยอดมาบวกกัน</span></p>`;
}

function erLinkCard(el, isFull, span, er) {
  if (!el || !el.on) return "";
  const head = `<div class="head"><h2>เวลาคัดกรองและอยู่ใน ER จาก NYFlow Link</h2><span class="pill plain">${linkMain(el) ? "ยอดหลักของหน้านี้ · " : ""}แตะบัตร / คัดกรองจริง</span></div>`;
  if (!el.ok) {
    return `<div class="card">${head}<p class="mut">อ่านข้อมูลจาก NYFlow Link ไม่ได้ชั่วคราว ตัวเลขจาก HiWin ด้านล่างยังแสดงตามปกติ</p></div>`;
  }
  const rd = el.rounded === true && !isFull;
  const c = el.counts || {}, tr = el.triage || {}, lo = el.los || {};
  const atNote = el.at ? ` · อ่านเมื่อ ${esc(el.at.slice(11))} น.` : "";
  if (c.total === 0) {
    return `<div class="card">${head}<p class="mut">ยังไม่มีเคส ER ใน NYFlow Link สำหรับช่วงนี้ (${esc(span)})${atNote}</p>${el.purgedDays > 0 ? `<p class="mut">หมายเหตุ: มี ${f(el.purgedDays)} วันในช่วงนี้ที่พ้นระยะเก็บข้อมูลรายเคส จึงไม่มีข้อมูลเวลาคัดกรอง/LOS รายเคส</p>` : ""}</div>`;
  }
  if (!linkMain(el)) {
    return `<div class="card">${head}<p class="mut">ช่วงนี้ NYFlow Link มีเคส ER ไม่ถึง 5 ราย หรือยังไม่มี (${esc(span)})${atNote} จึงใช้ยอด HiWin ด้านล่างเป็นหลักไปก่อน</p></div>`;
  }
  const tri = linkTimingSummary(tr, isFull, rd);
  const los = linkTimingSummary(lo, isFull, rd);
  const esiRows = (el.byEsi || [])
    .filter(x => x.id !== "unassigned" || (rd ? x.n > 0 : x.n !== 0))
    .map(x => {
      const st = x.los || {};
      const medTxt = st.med != null ? `<strong>${mins(st.med)}</strong>${isFull ? fewTag(st) : ""}` : `<span class="mut">${st.n === 0 ? "—" : "ไม่ถึง 5"}</span>`;
      const p80Txt = st.p80 != null ? mins(st.p80) : '<span class="mut">—</span>';
      return [
        `<strong>${ESI_LABEL[x.id] || esc(x.id)}</strong>${isFull && x.few ? ' <span class="pill warn">ข้อมูลน้อย</span>' : ""}`,
        linkCnt(x.n, rd),
        linkCnt(st.n, rd),
        medTxt,
        p80Txt,
      ];
    });
  const showItem = v => (rd ? v > 0 || v === -2 : v !== 0);
  const dispItems = Object.entries(el.byDisposition || {})
    .filter(([, v]) => showItem(v))
    .map(([k, v]) => `${DISP_LABEL[k] || esc(k)} <strong>${linkCnt(v, rd)}</strong>`);
  const notes = [
    "เวลารอแพทย์จริง (ESI Time-to-Doctor) ยังไม่มีใน NYFlow Link ตอนนี้วัดได้เฉพาะ ลงทะเบียน → คัดกรอง และ มาถึง → จำหน่าย",
    "เวลาคัดกรองนับเฉพาะเคสที่ลงทะเบียนที่ ER ใน HiWin และผูก VN แล้ว รายที่คัดกรองก่อนลงทะเบียนนับเป็น 0 นาที",
  ];
  if (rd ? tr.retro > 0 : tr.retro !== 0 && tr.retro != null) {
    notes.push(`มีเคสที่บันทึกเวลาคัดกรองย้อนหลัง/ประมาณการ ${linkCnt(tr.retro, rd)} (อาจทำให้เวลาคัดกรองคลาดเคลื่อน)`);
  }
  if (el.purgedDays > 0) {
    notes.push(`ช่วงนี้มี ${f(el.purgedDays)} วันที่พ้นระยะเก็บข้อมูลรายเคส จึงไม่รวมในค่าเปอร์เซ็นไทล์`);
  }
  // "ตอนนี้" มีเฉพาะวันนี้ และ Link นับจากเคสที่มาถึงในวันนั้น เคสค้างข้ามคืนจึงไม่อยู่ในเลขนี้ ต้องบอกบนการ์ด
  const first = scope === "today"
    ? `<span>ค้างเกิน 2 ชม. ตอนนี้</span><b>${linkCnt(lo.openOver2h, rd)}</b><small>จากที่ยังอยู่ใน ER ${linkCnt(c.open, rd)}<br>นับเฉพาะเคสที่มาถึงวันนี้${atNote}</small>`
    : `<span>อยู่ใน ER เกิน 2 ชม.</span><b>${linkCnt(lo.over2h, rd)}</b><small>จากเคสที่จำหน่ายแล้วและมีเวลา ${linkCnt(lo.n, rd)}</small>`;
  return `<div class="card">
    ${head}
    <div class="kpis er-lead">
      <div class="kpi navy">${first}</div>
      <div class="kpi teal"><span>เคส ER ${scope === "today" ? "วันนี้" : scope === "week" ? "ทั้งสัปดาห์" : "ช่วงที่เลือก"} (NYFlow Link)</span><b>${linkCnt(c.total, rd)}</b><small>จำหน่ายแล้ว ${linkCnt(c.closed, rd)} · ค้างอยู่ ${linkCnt(c.open, rd)} · ผูกบัตร/HN ${linkCnt(c.bound, rd)}</small></div>
      <div class="kpi"><span>อยู่ไม่เกิน 4 ชม. (เป้า ER)</span><b>${passTxt(lo.in4h)}</b><small>ของเคสที่จำหน่ายแล้วและมีเวลา ${linkCnt(lo.n, rd)} · เกิน 4 ชม. ${linkCnt(lo.over4h, rd)}</small></div>
      <div class="kpi"><span>มาถึง → จำหน่าย (ED LOS)</span><b>${los.main}</b><small>${los.sub}</small></div>
      <div class="kpi"><span>ลงทะเบียน HiWin → คัดกรอง (Triage)</span><b>${tri.main}</b><small>${tri.sub}</small></div>
    </div>
    ${delayBars(el, rd)}
    ${hiwinLine(er)}
    ${table(["ระดับ ESI", "เคสทั้งหมด", "จำหน่ายแล้ว (มีเวลา)", "ED LOS ค่ากลาง", "8 ใน 10 ไม่เกิน"], esiRows)}
    ${dispItems.length ? `<p class="mut"><strong>ผลจำหน่าย (Link):</strong> ${dispItems.join(" · ")}</p>` : ""}
    <p class="mut">${notes.join(" · ")}${atNote}</p>
  </div>`;
}
/** ผลเช็กว่าเวลาตรวจเสร็จของ ER ตรงกับบันทึกของใคร ไม่มีผลให้บอกเหตุผล ไม่ปล่อยว่าง */
function stampHTML(c, caps) {
  const cell = (n, all) => n === undefined ? "—" : `${cnt(n)}${n > 0 && all > 0 ? `<br><small class="mut">${p(n, all)}</small>` : ""}`;
  const none = !caps.hasTimeCols ? "บัญชีฐานข้อมูลยังอ่านเวลาตรวจเสร็จไม่ได้ จึงยังเช็กไม่ได้" : scope === "today" ? "ยังไม่มีผลเช็กของวันนี้" : scope === "custom" ? "ยังไม่มีผลเช็กในช่วงที่เลือก" : "สัปดาห์นี้เผยแพร่ก่อนมีผลเช็ก จะเริ่มแสดงในสัปดาห์ถัดไป ระหว่างนี้ดูที่ \"วันนี้\" ได้";
  return `<div class="card">
        <div class="head"><h2>เวลา "ตรวจเสร็จ" ตรงกับบันทึกของใคร</h2><span class="pill plain">ผลเช็กข้อมูล</span></div>
        ${c.stamp && c.drRecord ? `${table(["เวลาตรวจเสร็จ", "มีบันทึกแพทย์", "ไม่มีบันทึกแพทย์"], [["<strong>ทั้งหมด</strong>", cnt(c.drRecord.yes), cnt(c.drRecord.no)], ...STAMP_COLS.map(([s, name]) => [name, ...["yes", "no"].map(g => cell(c.stamp[g][s], c.drRecord[g]))])])}
        <p class="mut"><strong>วิธีอ่าน:</strong> ดูช่อง "ไม่มีบันทึกแพทย์" ถ้าส่วนใหญ่ "ตรงกับพยาบาล" เวลานี้น่าจะเกิดพร้อมการบันทึกของพยาบาล แต่ยังไม่ยืนยันว่าใครเป็นคนกด<br>
        "ตรง" = ห่างกันไม่เกิน 1 นาทีในวันที่ลงทะเบียน · แยกแพทย์กับพยาบาลจากจำนวนหลักของรหัสผู้บันทึก (5 หลัก = แพทย์, 4 หลัก = พยาบาล) ซึ่งยังรอ IT ยืนยัน</p>` : `<p class="mut">${none}</p>`}
      </div>`;
}
const unitName = c => `<strong>${c.label}</strong>${c.erRetrospective ? ` ${ER_TAG}` : ""}`;

// ช่วงที่รอนานสุด เทียบเฉพาะช่วงที่วัดตรงได้ ไม่เอาค่ากลางสองตัวมาลบกัน
const longestOf = c => [["ลงทะเบียน → ซักประวัติ", c?.overall?.regToHx?.med], [`ซักประวัติ → ${finName(c)}`, c?.overall?.hxToDr?.med]]
  .filter(x => x[1] != null).sort((a, b) => b[1] - a[1])[0] || null;

function worstOf(J) {
  const list = J.clinics.filter(c => c.id !== "all" && !calm(c)).map(c => [c.label, longestOf(c)]).filter(x => x[1]).map(([w, [s, m]]) => [w, s, m]);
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
// 120 นาทีเป็นเกณฑ์ OPD กับ NCD ตารางของ ER จึงไม่มีทั้งเส้น เลขบนหัวแกน และคำอธิบาย
const axHead = (max, line = true) => `<span class="ax-h"><span>0</span>${line ? `<span class="at" style="left:${axPos(120, max)}%">120</span>` : ""}<span>${max} นาที</span></span>`;
const axCls = c => calm(c) ? "grey" : (c.overall.regToRx.med ?? 0) > 120 ? "over" : "";
const axKey = (cls = "", goal = "เกณฑ์ 120 นาที") => `<p class="mut ax-key${cls}"><span><i class="m"></i>ค่ากลาง (ครึ่งหนึ่งไม่เกินนี้)</span><span><i class="p"></i>8 ใน 10 ไม่เกิน</span>${goal ? `<span><i class="t"></i>${goal}</span>` : ""}</p>`;
const AX_KEY = axKey(), GREY_KEY = axKey(" grey"), ER_KEY = axKey(" grey", "");

const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const dt = s => new Date(s.slice(0, 10) + "T00:00:00Z");
const dFull = s => `${dt(s).getUTCDate()} ${MO[dt(s).getUTCMonth()]} ${dt(s).getUTCFullYear() + 543}`;
const when = s => `${dFull(s)} ${s.slice(11)} น.`;

const VIEWS = {
  hosp: ["ภาพรวมเวลารอทั้ง รพ.", "รอนานที่ไหน"],
  opd: ["OPD ทั่วไป", "รอนานที่ช่วงไหน · 4 เส้นทาง"],
  ncd: ["คลินิก NCD / พิเศษ", "รอนานที่ช่วงไหน · 4 เส้นทาง"],
  er: ["ฉุกเฉิน ER (ESI & LOS)", "เวลาอาจรวมเวลาตรวจรักษา · ปลายทาง · สูตร ER"],
  support: ["แล็บ เอกซเรย์ และห้องยา", "รอรับยา · เวลาแล็บ · เอกซเรย์"],
  flow: ["ผังการไหล & รายชั่วโมง", "ผังจุดบริการ · รายชั่วโมง · คอขวด"],
  cmp: ["เปรียบเทียบสองช่วง", "ก่อน/หลัง หรือช่วง A กับช่วง B"],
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
  return `<strong>${mins(st.med)}</strong> <small>(${f(st.p25)}–${f(st.p75)}) · 8 ใน 10 ไม่เกิน ${f(st.p80)}</small>${fewTag(st)}`;
}

function fmtCompact(st, n) {
  if (st?.med == null) return noStat(n);
  return st.few ? `${mins(st.med)}*` : mins(st.med);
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
/** ทุกช่วงเวลาของหน่วย ใช้ชุดเดียวกันทั้งตารางบนจอและรายงาน: n = คนที่มีสิทธิ์มีเวลาช่วงนั้น */
function stepsOf(c, caps = null) {
  const o = c.overall, bn = c.bottlenecks || {}, recv = recvOf();
  const { stepHot, sumHot, labSlow, postLabSlow } = bnFlags(c), top = ranked(c) ? longestOf(c)?.[0] : null;
  const post = bn.postLabMed != null ? { med: bn.postLabMed, p80: bn.postLabP80 } : null;
  const only = id => c.routes?.find(r => r.id === id), labOnly = only("lab_only"), xrOnly = only("xr_only");
  const er = c.erRetrospective, fast = c.lab.zeroToFour, basic = caps && caps.hasTimeCols === false, over = (o.regToRx.med ?? 0) > 120;
  const step = (g, ic, name, st, n, x = {}) => ({ g, ic, name, st, n, hot: false, line: false, note: "", none: noStat(n), top: top === name, cls: x.hot ? "hot" : "", ...x });
  return [
    step(0, ["hx"], "ลงทะเบียน → ซักประวัติ", o.regToHx, c.n),
    step(0, ["dr"], `ซักประวัติ → ${finName(c)}`, o.hxToDr, c.n, { hot: stepHot, note: er ? "รวมเวลาตรวจรักษา ยังไม่ยืนยันว่าใครบันทึก" : "รวมเวลาที่แพทย์ตรวจ" }),
    step(1, ["lab"], "รับสิ่งส่งตรวจ → ผลแล็บออก", c.lab.geFive, c.lab.total, { hot: labSlow, note: fast?.pct ? `ไม่นับรายการที่ไม่ถึง 5 นาที (${passTxt(fast)})` : "นับเฉพาะ 5 นาทีขึ้นไป" }),
    er ? null : step(1, ["lab", "dr"], "ผลแล็บออก → แพทย์ตรวจเสร็จ", post, labOnly?.n, { hot: postLabSlow, note: "คนสั่งแล็บอย่างเดียว", tagOf: labOnly?.dxAtToDr }),
    step(1, ["xr"], "สั่งเอกซเรย์ → ถ่ายภาพ", c.xr.stats, c.xr.total, { note: "รวมรอคิวเอกซเรย์" }),
    er ? null : step(1, ["xr", "dr"], "ถ่ายภาพ → แพทย์ตรวจเสร็จ", xrOnly?.dxAtToDr, xrOnly?.n, { note: "คนสั่งเอกซเรย์อย่างเดียว" }),
    step(2, ["dr"], basic ? "ถึงบันทึกแรก (โหมดสิทธิ์พื้นฐาน)" : `ถึง${finName(c)}`, o.regToDr, c.n, { hot: sumHot, line: !er, note: basic ? "ใช้เวลาบันทึกแรกใน ovstdr แทนเวลาตรวจเสร็จ" : "" }),
    step(2, ["rx"], "ถึงห้องยา", o.regToRx, c.flow.rxTotal, { line: !er, cls: over ? "over" : "", note: er ? "" : "ยังไม่รวมรอรับยา" }),
    c.part ? null : step(2, ["got"], "ถึงรับยาจริง", recv, recv?.n, { line: !er, whole: true, note: recv ? `ทั้ง รพ. จากสแกน ${cnt(recv.n)}` : `ทั้ง รพ. · ${recvWhy()}`, none: recv ? "ซ่อน" : recvTxt(null) }),
  ].filter(Boolean);
}
const STEP_GROUPS = ["รอแต่ละช่วง", "เฉพาะคนส่งตรวจ", "นับรวมตั้งแต่ลงทะเบียน"], STEP_HINT = "ซ้อนกับช่วงด้านบนได้ จึงไม่ควรเอามาบวกกัน";

function stepsHTML(c, caps = null) {
  const list = stepsOf(c, caps), er = c.erRetrospective, grey = calm(c), max = axMax(list.map(x => x.st));
  const mark = x => x.whole ? x.note : [x.top ? '<span class="pill navy">นานสุด</span>' : "", x.hot ? '<span class="pill bad">จุดติดตาม</span>' : "", fewTag(x.tagOf || x.st).trim(), x.note].filter(Boolean).join(" ");
  const row = x => `<tr><th scope="row"><span class="step">${icons(x.ic)}<span>${x.name}</span></span></th><td>${x.st?.med != null ? `<strong>${mins(x.st.med)}</strong>` : `<span class="mut">${x.none}</span>`}</td><td class="axc">${axis(x.st, max, { line: x.line, cls: grey ? "grey" : x.cls })}</td><td data-l="8 ใน 10 ไม่เกิน">${x.st?.p80 != null ? mins(x.st.p80) : "—"}</td><td class="l">${mark(x)}</td></tr>`;
  return `<div class="scroll" tabindex="0" role="region" aria-label="เวลารอรายช่วง ${c.label}"><table class="waits"><thead><tr><th scope="col">ช่วง</th><th scope="col">ค่ากลาง</th><th scope="col" class="axc">${axHead(max, !er)}</th><th scope="col">8 ใน 10 ไม่เกิน</th><th scope="col" class="l">หมายเหตุ</th></tr></thead>
    ${STEP_GROUPS.map((t, g) => `<tbody><tr class="grp"><th colspan="5" scope="rowgroup">${t}${g === 1 ? ` <small>${STEP_HINT}</small>` : ""}</th></tr>${list.filter(x => x.g === g).map(row).join("")}</tbody>`).join("")}</table></div>${er ? ER_KEY : grey ? GREY_KEY : AX_KEY}`;
}

function labNote(c) {
  const bn = c.bottlenecks || {}, { labSlow, labHot, labCause } = bnFlags(c), d = bn.labDeltaHx;
  const cmp = d == null ? "" : d === 0 ? "คนสั่งแล็บใช้เวลาถึงแพทย์ตรวจเสร็จเท่ากับคนไม่สั่งตรวจ" : `คนสั่งแล็บอย่างเดียวใช้เวลาถึงแพทย์ตรวจเสร็จ${d > 0 ? "นานกว่า" : "สั้นกว่า"}คนไม่สั่งตรวจ <strong>${mins(Math.abs(d))}</strong>`;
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
  // จำนวนที่ซ่อนไม่มี % และไม่มีแถบ เพื่อไม่ให้ความยาวบอกใบ้
  const share = n => n > 0 && fl.total > 0 ? `${cnt(n)} (${p(n, fl.total)})` : cnt(n);
  const W = 760, H = 260;
  const leftX = 16, midX = 280, rightX = 560, boxW = 180;
  const yPos = [24, 84, 144, 204];
  const paths = [];
  const nodes = [];

  nodes.push(`<rect x="${leftX}" y="62" width="164" height="126" rx="10" fill="#102e42"/>`);
  nodes.push(`<text x="${leftX + 12}" y="94" fill="#9ad8d5" font-size="12.5" font-weight="700">ลงทะเบียน (vstdttm)</text>`);
  nodes.push(`<text x="${leftX + 12}" y="124" fill="#ffffff" font-size="${rough ? 18 : 22}" font-weight="700">${cnt(fl.total)}</text>`);
  nodes.push(`<text x="${leftX + 12}" y="150" fill="#cbd5e1" font-size="11.5">มีเวลาซักประวัติ: ${passTxt(c.overall.hxCov)}</text>`);
  nodes.push(`<text x="${leftX + 12}" y="170" fill="#cbd5e1" font-size="11.5">มีเวลา${finName(c)}: ${passTxt(c.overall.drCov)}</text>`);

  routes.forEach(([rid, label, color], i) => {
    const val = fl.routes[rid] ?? 0;
    const w = total > 0 && val > 0 ? Math.max(4, Math.round((val / total) * 44)) : val < 0 ? 4 : 2;
    const y = yPos[i];
    const startY = 95 + i * 20;
    paths.push(`<path d="M ${leftX + 164} ${startY} C ${leftX + 220} ${startY}, ${midX - 50} ${y + 22}, ${midX} ${y + 22}" fill="none" stroke="${color}" stroke-opacity="${val > 0 ? 0.45 : 0.15}" stroke-width="${w}"/>`);
    nodes.push(`<rect x="${midX}" y="${y}" width="${boxW}" height="44" rx="8" fill="#ffffff" stroke="${color}" stroke-width="2"/>`);
    nodes.push(`<text x="${midX + 10}" y="${y + 18}" fill="#17354a" font-size="13" font-weight="700">${label}</text>`);
    nodes.push(`<text x="${midX + 10}" y="${y + 35}" fill="#496273" font-size="12.5">${share(val)}</text>`);

    const rxVal = fl.rxByRoute[rid] ?? 0;
    const rw = total > 0 && rxVal > 0 ? Math.max(3, Math.round((rxVal / total) * 32)) : rxVal < 0 ? 3 : 1.5;
    paths.push(`<path d="M ${midX + boxW} ${y + 22} C ${midX + boxW + 45} ${y + 22}, ${rightX - 45} 62, ${rightX} 62" fill="none" stroke="#0f6e66" stroke-opacity="${rxVal > 0 ? 0.35 : 0.1}" stroke-width="${rw}"/>`);
  });

  nodes.push(`<rect x="${rightX}" y="24" width="184" height="76" rx="10" fill="#e5f5f2" stroke="#0f6e66" stroke-width="2"/>`);
  nodes.push(`<text x="${rightX + 12}" y="50" fill="#0f6e66" font-size="13" font-weight="700">ใบยาเข้าห้องยา (prtdttm)</text>`);
  nodes.push(`<text x="${rightX + 12}" y="78" fill="#102e42" font-size="19" font-weight="700">${cnt(fl.rxTotal)} <tspan font-size="13" fill="#496273">(${p(fl.rxTotal, fl.total)})</tspan></text>`);

  const outRows = OUT_LABEL.filter(([k]) => (fl.outcomes[k] ?? 0) !== 0);
  nodes.push(`<rect x="${rightX}" y="116" width="184" height="132" rx="10" fill="#ffffff" stroke="#d4e0e6" stroke-width="1.5"/>`);
  nodes.push(`<text x="${rightX + 12}" y="138" fill="#17354a" font-size="13" font-weight="700">สถานะจำหน่าย (ovstost)</text>`);
  (outRows.length ? outRows : [["home", "ยังไม่มีข้อมูล", "#94a3b8"]]).forEach(([k, lbl, col], idx) => {
    const oy = 158 + idx * (outRows.length > 4 ? 19 : 22);
    nodes.push(`<circle cx="${rightX + 16}" cy="${oy - 4}" r="4.5" fill="${col}"/>`);
    nodes.push(`<text x="${rightX + 28}" y="${oy}" fill="#17354a" font-size="12.5">${lbl}: ${f(fl.outcomes[k] ?? 0)}</text>`);
  });

  const rows = `<div class="route-rows"><p class="mut">ลงทะเบียน ${cnt(fl.total)} · ถึงห้องยา ${share(fl.rxTotal)}</p>
    <ul>${routes.map(([rid, label, color]) => { const n = fl.routes[rid] ?? 0; return `<li><span>${label}</span><b>${share(n)}</b><i class="route-bar" aria-hidden="true">${n > 0 && total ? `<i style="width:${Math.max(1, Math.round(100 * n / total))}%;background:${color}"></i>` : ""}</i><small>ถึงห้องยา ${cnt(fl.rxByRoute[rid] ?? 0)}</small></li>`; }).join("")}</ul>
    <p class="mut">สถานะจำหน่าย: ${outRows.map(([k, lbl]) => `${lbl} ${cnt(fl.outcomes[k])}`).join(" · ") || "ยังไม่มีข้อมูล"}<br>มีเวลาซักประวัติ ${passTxt(c.overall.hxCov)} · มีเวลา${finName(c)} ${passTxt(c.overall.drCov)}</p></div>`;
  return `<div class="sankey-wrap route-map"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="แผนภาพเส้นทางผู้ป่วย">${paths.join("")}${nodes.join("")}</svg></div>${rows}`;
}

// ช่องเป็นชื่อจุดบริการ เวลาอยู่บนลูกศร และทุกป้ายบอกว่านับจากไหนถึงไหน เพราะบางค่าเป็นของทุกคน บางค่าเฉพาะคนส่งตรวจ
function stationLegs(c) {
  const { stepHot, sumHot, labSlow, postLabSlow } = bnFlags(c), o = c.overall, er = c.erRetrospective, recv = recvOf();
  const only = id => c.routes?.find(r => r.id === id), xrOnly = only("xr_only"), fin = er ? finName(c) : "ตรวจเสร็จ";
  const leg = (st, n, sub, hot = false) => ({ main: st?.med != null ? mins(st.med) : noStat(n), sub, p80: st?.p80 != null ? `8 ใน 10 ≤${mins(st.p80)}` : "", hot });
  const after = (st, n, sub, hot) => er ? { main: "ไม่แสดง", sub: "เวลา ER อาจรวมเวลาตรวจรักษา", p80: "", hot: false } : leg(st, n, sub, hot);
  return {
    hx: leg(o.regToHx, c.n, "ลงทะเบียนถึงซักประวัติ"),
    dr: leg(o.hxToDr, c.n, `ซักประวัติถึง${fin} (ทุกคน)`, stepHot),
    lab: leg(c.lab.geFive, c.lab.total, "รับสิ่งส่งตรวจถึงผลออก", labSlow),
    labDr: after({ med: c.bottlenecks?.postLabMed, p80: c.bottlenecks?.postLabP80 }, only("lab_only")?.n, "ผลออกถึงตรวจเสร็จ", postLabSlow),
    xr: leg(c.xr.stats, c.xr.total, "สั่งเอกซเรย์ถึงถ่ายภาพ"),
    xrDr: after(xrOnly?.dxAtToDr, xrOnly?.n, "ถ่ายภาพถึงตรวจเสร็จ"),
    rx: { main: recvTxt(recv), sub: recv ? "รับยาใน 120 นาที" : "เวลารับยาจริง", p80: recv ? `ทั้ง รพ. ${cnt(recv.n)}` : "", hot: false },
    sum: leg(o.regToDr, c.n, `นับรวม ลงทะเบียนถึง${fin}`, sumHot),
  };
}

function drawStations(c) {
  const L = stationLegs(c), pass = c.overall.rx120, recv = recvOf();
  const counts = [`ลงทะเบียน ${cnt(c.n)}`, `แล็บ ${cnt(c.lab.total ?? 0)}`, `เอกซเรย์ ${cnt(c.xr.total ?? 0)}`, `พิมพ์ใบยา ${cnt(c.flow.rxTotal)}`,
    pass?.pct != null && !calm(c) ? `ถึงห้องยาใน 120 นาที ${passTxt(pass)}` : ""].filter(Boolean).join(" · ");
  const N = { reg: "1. ลงทะเบียน", hx: "2. ซักประวัติ", lab: "3A. ห้องแล็บ", xr: "3B. เอกซเรย์", dr: "4. ห้องตรวจแพทย์", rx: "5. รับยา" };

  const box = (x, y, name, dashed) => `<rect x="${x}" y="${y - 27}" width="136" height="54" rx="10" fill="${dashed ? "#e6f4f1" : "#ffffff"}" stroke="${dashed ? "#0f6e66" : "#102e42"}" stroke-width="1.5"${dashed ? ' stroke-dasharray="5,4"' : ""}/><text x="${x + 68}" y="${y + 5}" text-anchor="middle" fill="#102e42" font-size="15" font-weight="700">${name}</text>`;
  // เส้นกับป้าย: เวลาอยู่เหนือเส้น คำอธิบายอยู่ใต้เส้น
  const arrow = (id, d, x, y, dashed) => {
    const l = L[id], col = l.hot ? "#9f1f17" : dashed ? "#0f6e66" : "#496273";
    return `<path d="${d}" fill="none" stroke="${col}" stroke-width="${l.hot ? 3 : 1.75}"${dashed ? ' stroke-dasharray="4,3"' : ""} marker-end="url(#ny-${l.hot ? "hot" : dashed ? "teal" : "arr"})"/>
      <text x="${x}" y="${y - 10}" text-anchor="middle" fill="${l.hot ? "#9f1f17" : "#102e42"}" font-size="19" font-weight="700">${l.main}${l.hot ? '<tspan font-size="13"> จุดติดตาม</tspan>' : ""}</text>
      <text x="${x}" y="${y + 20}" text-anchor="middle" fill="#496273" font-size="14">${l.sub}</text>
      ${l.p80 ? `<text x="${x}" y="${y + 39}" text-anchor="middle" fill="#496273" font-size="14">${l.p80}</text>` : ""}`;
  };
  const say = id => `${L[id].sub} ${L[id].main}${L[id].hot ? " จุดติดตาม" : ""}`;
  const mark = (id, col) => `<marker id="ny-${id}" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="12" orient="auto"><path d="M 1 1 L 9 5 L 1 9 z" fill="${col}"/></marker>`;
  const svg = `<div class="sankey-wrap station-map"><svg viewBox="0 0 1120 400" role="img" aria-label="ผังจุดบริการ (${c.label}): ${Object.keys(L).map(say).join(" · ")}">
    <defs>${mark("arr", "#496273")}${mark("hot", "#9f1f17")}${mark("teal", "#0f6e66")}</defs>
    ${arrow("hx", "M 138 180 H 294", 216, 180)}
    ${arrow("lab", "M 364 153 V 58 Q 364 46 376 46 H 512", 440, 46)}
    ${arrow("labDr", "M 650 46 H 780 Q 792 46 792 58 V 151", 722, 46)}
    ${arrow("dr", "M 432 180 H 722", 577, 180)}
    ${arrow("xr", "M 364 207 V 290 Q 364 302 376 302 H 512", 440, 302)}
    ${arrow("xrDr", "M 650 302 H 780 Q 792 302 792 290 V 209", 722, 302)}
    ${arrow("rx", "M 860 180 H 980", 921, 180, true)}
    <path d="M 70 214 V 376 H 260 M 600 376 H 826 V 214" fill="none" stroke="${L.sum.hot ? "#9f1f17" : "#a9bac4"}" stroke-width="${L.sum.hot ? 3 : 1.5}"/>
    <text x="430" y="381" text-anchor="middle" fill="${L.sum.hot ? "#9f1f17" : "#17354a"}" font-size="14">${L.sum.sub} <tspan font-size="16" font-weight="700">${L.sum.main}</tspan>${L.sum.hot ? " จุดติดตาม" : ""}</text>
    ${box(2, 180, N.reg)}${box(296, 180, N.hx)}${box(514, 46, N.lab)}${box(514, 302, N.xr)}${box(724, 180, N.dr)}${box(982, 180, N.rx, true)}
  </svg></div>`;

  // จอแคบ: ผังเดียวกันเรียงลงล่าง
  const st = (name, cls = "") => `<div class="st-box ${cls}">${name}</div>`;
  const go = id => { const l = L[id]; return `<div class="st-leg${l.hot ? " hot" : ""}" data-leg="${id}"><b>${l.main}</b>${l.hot ? ' <span class="pill bad">จุดติดตาม</span>' : ""}<small>${[l.sub, l.p80].filter(Boolean).join(" · ")}</small></div>`; };
  const list = `<div class="station-list">${st(N.reg)}${go("hx")}${st(N.hx)}
    <div class="st-side"><span class="mut">เฉพาะคนส่งตรวจ</span>${go("lab")}${st(N.lab)}${go("labDr")}</div>
    <div class="st-side">${go("xr")}${st(N.xr)}${go("xrDr")}</div>
    ${go("dr")}${st(N.dr)}${go("rx")}${st(N.rx, "scan")}
    <div class="st-sum${L.sum.hot ? " hot" : ""}">${L.sum.sub} <b>${L.sum.main}</b>${L.sum.hot ? ' <span class="pill bad">จุดติดตาม</span>' : ""}</div></div>`;

  return `<p class="mut">${counts}</p>${svg}${list}<p class="mut">เวลาบนลูกศรเป็นค่ากลางของคนที่มีเวลาช่วงนั้น จึงบวกกันไม่ได้${c.erRetrospective ? "" : " · ช่วงหลังผลแล็บและหลังถ่ายภาพ นับเฉพาะคนที่สั่งตรวจอย่างเดียว"}${recv ? "" : ` · รับยา: ${recvWhy()}`}</p>`;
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
    const { drHot, labSlow, postLabSlow, labHot } = bnFlags(c), o = c.overall, judge = !calm(c), b08 = c.bands.find(b => b.id === "before08");
    if (judge && b08 && rxClsOf(b08.rx120) === "bad") {
      waits.push({
        sev: "high", badge: "มาเช้ารอนาน",
        title: `${c.label}: คนที่มาก่อน 08:00 น. ถึงห้องยาใน 120 นาทีเพียง ${passTxt(b08.rx120)}`,
        desc: `${b08.regToRx.med != null ? `ค่ากลางถึงห้องยา ${mins(b08.regToRx.med)} ` : ""}ยังไม่รวมรอรับยา · ลองเหลื่อมเวลานัดหรือเจาะเลือดล่วงหน้า`,
      });
    }
    if (judge && c.bottlenecks?.labDeltaHx != null && c.bottlenecks.labDeltaHx >= 25) {
      waits.push({
        sev: "high", badge: "รอเพราะแล็บ",
        title: `${c.label}: คนสั่งแล็บใช้เวลาถึงแพทย์ตรวจเสร็จนานกว่าคนไม่สั่งตรวจ ${mins(c.bottlenecks.labDeltaHx)}`,
        desc: c.bottlenecks.postLabMed != null && !postLabSlow
          ? `หลังผลแล็บออกถึงแพทย์ตรวจเสร็จ ค่ากลาง ${mins(c.bottlenecks.postLabMed)}`
          : "เทียบคนสั่งแล็บอย่างเดียวกับคนไม่สั่งตรวจ",
      });
    }
    if (drHot) {
      const byStep = bnFlags(c).stepHot;
      waits.push({
        sev: "high", badge: "จุดติดตาม", top: true,
        title: byStep ? `${c.label}: ซักประวัติถึงแพทย์ตรวจเสร็จ ค่ากลาง ${mins(o.hxToDr.med)}` : `${c.label}: ลงทะเบียนถึงแพทย์ตรวจเสร็จ ค่ากลาง ${mins(o.regToDr.med)}`,
        desc: `เกณฑ์ติดตาม ${mins(byStep ? LIMIT.hxToDr : LIMIT.regToDr)}`,
      });
    }
    // ใช้ธงเดียวกับผังการไหล ห้องแล็บที่ขึ้นแดงในผังจึงอยู่ในรายการนี้เสมอ
    if (labHot) {
      waits.push({
        sev: "high", badge: "จุดติดตาม",
        title: `${c.label}: ${[labSlow ? `ตรวจแล็บค่ากลาง ${mins(c.lab.geFive.med)}` : "", postLabSlow ? `ผลแล็บออกถึงแพทย์ตรวจเสร็จ ค่ากลาง ${mins(c.bottlenecks.postLabMed)}` : ""].filter(Boolean).join(" · ")}`,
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
    title: `ฉุกเฉิน ER: เวลาอาจรวมเวลาตรวจรักษา${lowCov(er.lab.cov) ? ` · มีเวลาแล็บครบ ${passTxt(er.lab.cov)}` : ""}`,
    desc: "ใช้ NYFlow Link ER หรือ HiwinScan ER วัดเวลารอจริง",
  });
  return { waits, quality };
}
const ruleHTML = r => `<div class="rule ${r.sev || ""}"><div><strong>${r.title}</strong><div class="mut">${r.desc}</div></div>${r.badge ? `<span class="pill ${r.sev === "high" ? "bad" : "warn"}">${r.badge}</span>` : ""}</div>`;

function unitTable(J) {
  const list = J.clinics.filter(x => x.id !== "all"), max = axMax(list.map(c => c.overall.regToRx));
  return `<div class="scroll" tabindex="0" role="region" aria-label="เวลาถึงห้องยาแยกหน่วย"><table class="waits"><thead><tr><th scope="col">จุดบริการ</th><th scope="col">ค่ากลาง</th><th scope="col" class="axc">${axHead(max)}</th><th scope="col">8 ใน 10 ไม่เกิน</th><th scope="col">ถึงห้องยาใน 120 นาที</th><th scope="col" class="l">ช่วงที่รอนานสุด</th></tr></thead><tbody>${list.map(c => {
    const st = c.overall.regToRx, top = longestOf(c), v = { "10100": "opd", c0100: "ncd", "20100": "er", z0200: "flow/z0200", other: "flow/other" }[c.id];
    return `<tr><th scope="row">${v ? `<a href="#${v}">${c.label}</a>` : c.label}${c.erRetrospective ? ` ${ER_TAG}` : ""}${J.full && c.few ? ' <span class="pill warn">ข้อมูลน้อย</span>' : ""}<small>${cnt(c.n)}</small></th><td>${st.med != null ? `<strong>${mins(st.med)}</strong>` : `<span class="mut">${noStat(c.flow.rxTotal)}</span>`}</td><td class="axc">${axis(st, max, { line: !c.erRetrospective, cls: axCls(c) })}</td><td data-l="8 ใน 10 ไม่เกิน">${st.p80 != null ? mins(st.p80) : "—"}</td><td data-l="ถึงห้องยาใน 120 นาที">${c.erRetrospective ? '<span class="mut">ใช้เกณฑ์ ER</span>' : calm(c) ? passTxt(c.overall.rx120) : passBar(c.overall.rx120)}</td><td class="l" data-l="ช่วงที่รอนานสุด">${c.id === "z0200" ? '<span class="mut">ไม่จัดอันดับ เวลารวมการรักษา</span>' : c.id === "other" ? '<a href="#flow/other">ดูแยกคลินิก</a>' : top ? `${top[0]} <strong>${mins(top[1])}</strong>` : "—"}</td></tr>`;
  }).join("")}</tbody></table></div>${axKey("", "เกณฑ์ 120 นาที (ไม่ใช้กับ ER)")}`;
}

// "หน่วยอื่นรวมกัน" แยกรายคลินิก: ค่ากลางของหลายหน่วยรวมกันบอกไม่ได้ว่าใครรอนาน
const partSeg = c => `<div class="seg parts" id="partSeg" role="group" aria-label="เลือกคลินิกในหน่วยอื่น">${[{ id: "", label: "ทุกคลินิก" }, ...c.parts].map(x => `<button type="button" data-part="${x.id}" aria-pressed="${x.id === flowPart}">${x.label}</button>`).join("")}</div>`;
const NO_NAME = "รหัสหน่วยที่ NYFlow ยังไม่มีชื่อ ต้องขอรายชื่อหน่วยจาก IT ก่อนจึงแยกได้";

const FEW = "น้อยกว่า 10 ครั้ง ยังไม่แสดงเวลา";

function partsTable(c, isFull = false) {
  const max = axMax(c.parts.map(x => x.regToRx)), t = st => st.med != null ? mins(st.med) : null;
  return `<div class="scroll" tabindex="0" role="region" aria-label="เวลารอแยกคลินิกในหน่วยอื่น"><table class="waits"><thead><tr><th scope="col">คลินิก</th><th scope="col">ถึงห้องยา</th><th scope="col" class="axc">${axHead(max)}</th><th scope="col">รอซักประวัติ</th><th scope="col">ซักประวัติถึงแพทย์ตรวจเสร็จ</th><th scope="col">ถึงห้องยาใน 120 นาที</th></tr></thead><tbody>${c.parts.map(x => {
    const hideFew = !isFull && x.few;
    const none = x.n === 0 || hideFew ? "—" : "ไม่ถึง 5", cell = st => (!hideFew && t(st)) ? `${t(st)}${isFull && st.few ? " *" : ""}` : `<span class="mut">${none}</span>`;
    const smallNote = x.few && x.n > 0 ? (isFull ? ' · <span class="pill warn">ข้อมูลน้อย</span>' : ` · ${FEW}`) : "";
    return `<tr><th scope="row"><a href="#flow/other/${x.id}">${x.label}</a><small>${cnt(x.n)}${smallNote}</small></th><td>${!hideFew && t(x.regToRx) ? `<strong>${t(x.regToRx)}</strong>${isFull && x.regToRx.few ? " *" : ""}` : `<span class="mut">${none}</span>`}</td><td class="axc">${axis(hideFew ? null : x.regToRx, max, { cls: "grey" })}</td><td data-l="รอซักประวัติ">${cell(x.regToHx)}</td><td data-l="ซักประวัติถึงแพทย์ตรวจเสร็จ">${cell(x.hxToDr)}</td><td data-l="ถึงห้องยาใน 120 นาที">${passTxt(x.rx120)}</td></tr>`;
  }).join("")}</tbody></table></div>${GREY_KEY}<p class="mut">${isFull ? "* ข้อมูลน้อยกว่า 10 ครั้ง ค่ากลางแกว่งง่าย · " : ""}เวลาเป็นค่ากลาง กดชื่อคลินิกเพื่อดูทุกช่วง · "หน่วยที่ยังไม่มีชื่อในระบบ" = ${NO_NAME}</p>`;
}

function partView(x, isFull = false, caps = null) {
  if (x.n === 0 || (!isFull && x.few)) return `<div class="card"><h2>${x.label}</h2><p>${x.n === 0 ? "ยังไม่มีผู้รับบริการในช่วงนี้" : `รับบริการ ${cnt(x.n)} · ${FEW}`}</p><p class="mut">ค่ากลางจากไม่กี่ครั้งแกว่งมากและอาจชี้ถึงตัวบุคคล${scope === "today" ? " ลองเลือกสัปดาห์ล่าสุดที่จบแล้วหรือรายเดือน" : ""}${x.id === "unnamed" ? ` · ${NO_NAME}` : ""}</p></div>`;
  const c = partShape(x.id, x.label, x), rx = x.regToRx, top = longestOf(c), none = noStat(c.flow.rxTotal);
  return `${x.few ? `<div class="msg warn"><strong>ข้อมูลน้อย (${cnt(x.n)}):</strong> จำนวนน้อยกว่า 10 ครั้ง ค่ากลางและ P80 อาจแกว่งมากจากเพียงไม่กี่ราย</div>` : ""}
    <div class="kpis lead">
      <div class="kpi navy"><span>รับบริการ</span><b>${cnt(x.n)}</b><small>${x.label}</small></div>
      <div class="kpi"><span>ช่วงที่รอนานสุด</span><b>${top ? mins(top[1]) : none}</b><small>${top ? `${top[0]} (ค่ากลาง)` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</small></div>
      <div class="kpi"><span>ลงทะเบียนถึงห้องยา</span><b>${rx.med != null ? mins(rx.med) : none}</b><small>${rx.p80 != null ? `8 ใน 10 ไม่เกิน ${mins(rx.p80)}` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</small></div>
      <div class="kpi"><span>ถึงห้องยาใน 120 นาที</span><b>${passTxt(x.rx120)}</b><small>ยังไม่รวมรอรับยา</small></div>
    </div>
    <div class="card">
      <div class="head"><h2>รอนานที่ช่วงไหน (${x.label})</h2><span class="pill plain">ยังไม่มีเกณฑ์ของหน่วยนี้</span></div>
      ${stepsHTML(c, caps)}
      <p class="mut">${x.id === "unnamed" ? `${NO_NAME} · ` : ""}หน่วยนี้ยังไม่มีเกณฑ์เวลา จึงไม่ให้สีหรือป้ายจุดติดตาม · ค่ากลางแต่ละแถวมาจากคนที่มีเวลาช่วงนั้น จึงบวกกันไม่ได้</p>
    </div>`;
}

// จอทีวี: อ่านจากไกลในไม่กี่วินาที ไม่มีอะไรให้กด
function tvBoard(J, span) {
  const recv = recvOf(), w = worstOf(J), rx = rxWait(J), { waits } = buildRules(J), extra = waits.filter(r => !r.top), one = extra.find(r => w && r.title.startsWith(w[0])) || extra[0];
  const list = J.clinics.filter(x => ["10100", "c0100", "20100"].includes(x.id)), max = axMax(list.map(c => c.overall.regToRx));
  return `<div class="tvb">
    <div class="tv-top">
      <section class="tv-big ${passClsOf(recv)}"><h2>รับยาใน 120 นาที (ทั้ง รพ.)</h2><b class="${recv ? "" : "wait"}">${recvTxt(recv)}</b><p>เป้า ≥80% · ${recv ? `จากสแกน ${cnt(recv.n)}` : recvWhy()}</p></section>
      <section class="tv-big"><h2>รอนานสุด${scope === "today" ? "วันนี้" : scope === "week" ? "ในสัปดาห์" : "ช่วงที่เลือก"}</h2><b class="${w ? "" : "wait"}">${w ? mins(w[2]) : "รอข้อมูล"}</b><p>${w ? `<strong>${w[0]}</strong> ช่วง${w[1]}` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</p></section>
    </div>
    <section class="tv-units"><div class="tv-row tv-h"><span>ค่ากลางถึงห้องยา</span><span></span>${axHead(max)}<span>ใน 120 นาที</span></div>${list.map(c => {
      const st = c.overall.regToRx, s = c.overall.rx120;
      return `<div class="tv-row"><span class="n">${c.label}${c.erRetrospective ? "<small>เวลาอาจรวมเวลาตรวจรักษา</small>" : ""}</span><b>${st.med != null ? mins(st.med) : noStat(c.flow.rxTotal)}</b>${axis(st, max, { line: !c.erRetrospective, cls: axCls(c) })}<b class="${c.erRetrospective ? "" : rxClsOf(s)}">${c.erRetrospective ? "—" : passTxt(s)}</b></div>`;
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

/** มุมมองย่อยในรูปเดียวกับคลินิก ตารางรอแต่ละช่วงจึงใช้ชุดเดียวกัน */
const typeOf = (c, type) => partShape(c.id, `${c.label} · ${TYPES[type][0]}`, c.split[type]);
function partShape(id, label, x) {
  const n = x.n === 0 ? 0 : -1;
  return {
    id, label, n: x.n, part: true, erRetrospective: false,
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

function unitView(c, span, caps = null) {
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
      <div class="head"><h2>รอนานที่ช่วงไหน (${c.label})</h2><span class="pill ${lowCov(c.overall.drCov) ? "bad" : "plain"}">มีเวลาแพทย์ตรวจเสร็จ ${passTxt(c.overall.drCov)}</span></div>
      ${stepsHTML(c, caps)}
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
          ["เส้นทาง", "ครั้ง", "ซักประวัติ→ตรวจเสร็จ", "ลงทะเบียน→ตรวจเสร็จ", "หลังผล→ตรวจเสร็จ"],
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

let D = null, SCAN = null, D_PUB = null, SCAN_PUB = null, CUSTOM = null, CUSTOM_PUB = null, CUSTOM_SCAN = null, CUSTOM_SCAN_PUB = null, scope = "today", view = "hosp", flowClinic = "10100", flowPart = "", flowMode = "stations", visitType = "all", offline = false, scanLost = false, customReq = 0;

function readHash() {
  const [h, clin, part] = (location.hash || "").replace(/^#/, "").split("/"); // เช่น #flow/other/40100
  if (h === "flow" && clin) { flowClinic = clin; flowPart = part === "neck" ? "" : part || ""; if (part === "neck") flowMode = "neck"; } // #flow/10100/neck = คอขวดตามเวลา
  return Object.hasOwn(VIEWS, h) ? h : "hosp";
}

/** ช่วงที่ผังคอขวดใช้: เฉพาะช่วงที่จบแล้ว (unfinished = วันนี้หรือช่วงที่ยังไม่จบ) */
function neckPeriod(J) {
  const p = scope === "custom" ? CUSTOM?.period : null, hasWeek = Boolean(D?.week?.from);
  const base = { full: Boolean(J.full === true && (scope === "custom" ? CUSTOM?.full?.user : D?.full?.user)), hasWeek, openWeek: () => setScope("week") };
  if (scope === "today" || p?.partial) return { ...base, unfinished: true };
  if (scope === "week") return { ...base, kind: "week", query: `week=${J.from}` };
  return { ...base, kind: p.kind, query: p.kind === "month" ? `month=${p.from.slice(0, 7)}` : `${p.kind === "week" ? "week" : "date"}=${p.from}` };
}
const neckLine = caps => (window.nyflowNeck && caps.hasTimeCols ? '<div id="neckLine"></div>' : "");
function openNeck(clinic) {
  flowClinic = clinic; flowPart = ""; flowMode = "neck"; view = "flow";
  history.pushState(null, "", `#flow/${clinic}/neck`);
  if (scope === "today" && D?.week) setScope("week"); else draw();
  window.scrollTo?.(0, 0);
}

function syncNav(J) {
  const [title, sub] = VIEWS[view] || VIEWS.hosp;
  $("pageTitle").textContent = title;
  $("pageSub").textContent = sub;
  $("goalPill").textContent = view === "er" || (view === "flow" && flowClinic === "20100") ? "เป้า ER: อยู่ไม่เกิน 4 ชม." : "เกณฑ์ ≤120 นาที (ถึงรับยา)";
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

// --- รายงานหน้า "ภาพรวมเวลารอ" และหน้า OPD/NCD ใช้ตัวเลขชุดเดียวกับหน้าจอ
const DEFS = [
  ["ค่ากลาง", "ครึ่งหนึ่งใช้เวลาไม่เกินนี้"],
  ["8 ใน 10 ไม่เกิน", "8 ใน 10 ครั้งใช้เวลาไม่เกินนี้ (P80)"],
  ["ลงทะเบียนถึงห้องยา", "ลงทะเบียนถึงพิมพ์ใบยาที่ห้องยา ยังไม่รวมรอรับยา"],
  ["รับยาใน 120 นาที", "ลงทะเบียนถึงสแกนรับยา เฉพาะคนที่สแกน เป้า 80% ขึ้นไป"],
  ["<5 / ซ่อน / ไม่ถึง 5", "มี 1–4 ครั้ง / ปิดไว้เพราะย้อนหากลุ่มเล็กได้ / มีเวลาไม่พอคิดค่ากลาง"],
];
const DEF_FEW = ["0–4", "ไม่มีเลยหรือมี 1–4 ครั้ง ไม่แยกให้ เพื่อกันการย้อนหากลุ่มเล็ก"];
const NOTES = [
  "ลงทะเบียนถึงห้องยายังไม่รวมรอรับยา เวลาจริงจะนานกว่านี้",
  ER_TIME_WARNING,
  "ไตเทียมอยู่นานเพราะการรักษา และหน่วยอื่นรวมหลายคลินิกที่ทำงานต่างกัน จึงไม่จัดอันดับช่วงที่รอนานสุด",
];
const REP_NONE = { "20100": "", z0200: "ไม่จัดอันดับ", other: "ไม่จัดอันดับ" };

/** กราฟแท่งในรายงาน: แท่งเข้ม = ค่ากลาง แท่งอ่อน = 8 ใน 10 ไม่เกิน แถวละ { name, st, col, none } */
function barChart(list, label, L = 150) {
  const W = 900, X = 670, H0 = 34, step = 34, H = H0 + list.length * step + 8, max = axMax(list.map(c => c.st)), x = v => Math.round(10 * (L + (X - L) * Math.min(1, v / max))) / 10;
  const txt = (a, y, t, o = "") => `<text x="${a}" y="${y}" font-size="15" fill="#17354a" ${o}>${t}</text>`, out = [];
  for (let v = 0; v <= max; v += 60) if (v !== 120) out.push(`<line x1="${x(v)}" x2="${x(v)}" y1="${H0 - 6}" y2="${H - 8}" stroke="#d4e0e6"/>`, txt(x(v), 18, v === max ? `${v} นาที` : v, 'text-anchor="middle"'));
  list.forEach((c, i) => {
    const s = c.st, y = H0 + i * step, col = c.col;
    out.push(txt(L - 12, y + 20, c.name, 'text-anchor="end" font-weight="600"'));
    if (s?.med != null) out.push(`<rect x="${L}" y="${y + 5}" width="${x(s.p80 ?? s.med) - L}" height="20" fill="${col}" opacity=".28"/><rect x="${L}" y="${y + 5}" width="${x(s.med) - L}" height="20" fill="${col}"/>`, txt(X + 24, y + 20, `<tspan font-weight="700">${mins(s.med)}</tspan>${s.p80 != null ? ` · 8 ใน 10 ≤${s.p80}` : ""}`));
    else out.push(txt(L + 8, y + 20, c.none));
  });
  out.push(`<line x1="${x(120)}" x2="${x(120)}" y1="${H0 - 8}" y2="${H - 8}" stroke="#102e42" stroke-width="2" stroke-dasharray="5 4"/>`, txt(x(120), 18, "120", 'text-anchor="middle" font-weight="700"'));
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">${out.join("")}</svg>`;
}
const BAR_COL = { grey: "#6f8794", over: "#9f1f17", hot: "#b45309" }, BAR = "#0f6e66";
const unitChart = list => barChart(list.map(c => ({ name: c.label, st: c.overall.regToRx, col: BAR_COL[axCls(c)] || BAR, none: noStat(c.flow.rxTotal) })), "ค่ากลางลงทะเบียนถึงห้องยาแยกหน่วย");

/** หนึ่งแถวต่อหนึ่งตัวเลข ใช้ทำ CSV */
function hospRows(J) {
  const { VAL } = window.nyflowReport, out = [], recv = recvOf(), days = (activeScan()?.days || []).filter(x => x.day >= J.from && x.day <= J.until);
  const add = (unit, metric, val, of, def, warn = "", o = {}) => out.push({ from: J.from, until: J.until, unit, metric, val, of, def, warn, ...o });
  const D1 = DEFS[0][1], D2 = DEFS[1][1], D3 = DEFS[2][1], D4 = DEFS[3][1];
  for (const c of J.clinics) {
    const all = c.id === "all", o = c.overall, unit = all ? "ทั้ง รพ." : c.label, late = NOTES[0];
    add(unit, "รับบริการ", VAL.count(c.n), "ครั้ง", "จำนวนครั้งที่ลงทะเบียน");
    if (all) continue;
    const warn = c.erRetrospective ? NOTES[1] : c.id === "z0200" || c.id === "other" ? NOTES[2] : "";
    for (const [k, st, n] of [["ลงทะเบียนถึงห้องยา", o.regToRx, c.flow.rxTotal], ["ลงทะเบียนถึงซักประวัติ", o.regToHx, c.n], [`ซักประวัติถึง${finName(c)}`, o.hxToDr, c.n]])
      for (const [q, v, d] of [["ค่ากลาง", st.med, D1], ["8 ใน 10 ไม่เกิน", st.p80, D2]]) add(unit, `${k} (${q})`, VAL.time(v, n), "นาที", k === "ลงทะเบียนถึงห้องยา" ? `${D3} · ${d}` : d, [k === "ลงทะเบียนถึงห้องยา" ? late : "", warn].filter(Boolean).join(" · "));
    add(unit, "ถึงห้องยาใน 120 นาที", c.erRetrospective ? ["", "ไม่ใช้กับหน่วยนี้"] : VAL.share(o.rx120), "%", D3, [late, c.erRetrospective ? "ER ใช้เกณฑ์ของ ER" : warn].filter(Boolean).join(" · "));
  }
  const none = ["", scanIssue()?.[1] || "ไม่มีข้อมูล"];
  add("ห้องยา (ทั้ง รพ.)", "รับยาใน 120 นาที", recv ? VAL.share(recv) : none, "%", D4);
  add("ห้องยา (ทั้ง รพ.)", "สแกนรับยา", recv ? VAL.count(recv.n) : none, "ครั้ง", D4);
  add("ห้องยา (ทั้ง รพ.)", "ลงทะเบียนถึงรับยา (ค่ากลาง)", recv ? VAL.time(recv.med, recv.n) : none, "นาที", D4);
  add("ห้องยา (ทั้ง รพ.)", "ลงทะเบียนถึงรับยา (8 ใน 10 ไม่เกิน)", recv ? VAL.time(recv.p80, recv.n) : none, "นาที", D4);
  for (const x of days) add("ห้องยา (ทั้ง รพ.)", "พิมพ์ใบยาถึงรับยา รายวัน (ค่ากลาง)", VAL.time(x.pharmacy?.med, x.pharmacy?.n), "นาที", D1, "ค่ากลางของหลายวันเอามารวมหรือเฉลี่ยกันไม่ได้", { from: x.day, until: x.day, part: "รายวัน" });
  return out;
}

function spanLabel(J) {
  if (scope === "today") return `วันที่ ${dFull(J.from)}`;
  if (scope === "week") return `สัปดาห์ที่จบแล้ว ${dFull(J.from)} ถึง ${dFull(J.until)}`;
  if (CUSTOM?.period?.kind === "week") {
    const end = new Date(Date.parse(J.from + "T00:00:00Z") + 6 * 864e5).toISOString().slice(0, 10);
    return `สัปดาห์ จ. ${dFull(J.from)} ถึง อา. ${dFull(end)}${CUSTOM.period.partial ? ` · ยังไม่ครบสัปดาห์ (ข้อมูลถึง ${dFull(J.until)})` : ""}`;
  }
  if (CUSTOM?.period?.kind === "month") {
    return `เดือน ${MO[dt(J.from).getUTCMonth()]} ${dt(J.from).getUTCFullYear() + 543} (${dFull(J.from)} ถึง ${dFull(J.until)}${CUSTOM.period.partial ? " · ยังไม่จบเดือน" : ""})`;
  }
  return `วันที่เลือก ${dFull(J.from)}`;
}

/** ทุกรายงานของหน้านี้ผ่านตรงนี้: ใช้ชุดปกปิด (D_PUB / CUSTOM_PUB) เสมอ ห้ามนำเลขเต็มออกไปเป็นไฟล์ PDF/CSV/PNG */
function masked(build) {
  const isCustom = scope === "custom";
  const src = isCustom ? (CUSTOM_PUB || CUSTOM) : (D_PUB || D);
  const srcScan = isCustom ? (CUSTOM_SCAN_PUB || CUSTOM_SCAN) : (SCAN_PUB || SCAN);
  const prevD = D, prevScan = SCAN, prevCS = CUSTOM_SCAN, was = rough;
  const J = isCustom ? src.journey : scope === "today" ? src.today : src.week;
  const partial = isCustom ? Boolean(src.period?.partial) : scope === "today";
  try {
    D = src; SCAN = srcScan; CUSTOM_SCAN = srcScan;
    rough = partial || J?.rounded === true; // รายงานของช่วงที่ยังไม่จบปัดเสมอ เพราะไฟล์ถูกส่งต่อได้
    const kind = (isCustom && { week: "สัปดาห์", month: "เดือน" }[src.period?.kind]) || "วัน";
    return build(J, {
      name: `${J.from}${partial ? `-ยังไม่ครบ${kind}` : J.from === J.until ? "" : `_${J.until}`}`,
      range: J.from === J.until ? `วันที่ ${dFull(J.from)}` : `${dFull(J.from)} ถึง ${dFull(J.until)}`, dataAt: isCustom ? (src.fetchedAt || src.status?.fetchedAt) : scope === "today" ? src.status.fetchedAt : src.weekAt, partial,
      flags: partial ? [`ข้อมูลยังไม่ครบ${kind} ตัวเลขจะเปลี่ยนอีก ห้ามใช้เทียบกับ${kind}ที่จบแล้ว`] : [],
    });
  } finally { D = prevD; SCAN = prevScan; CUSTOM_SCAN = prevCS; rough = was; }
}
const repKpi = (k, v, s) => `<div><dt>${k}</dt><dd>${v}</dd><small>${s}</small></div>`;
const REP_KEY = '<p class="rep-key"><i class="m"></i>ค่ากลาง <i class="p"></i>8 ใน 10 ไม่เกิน <i class="t"></i>120 นาที';
const ROUND_NOTE = "ยอดและเปอร์เซ็นต์ปัดทีละ 5 (\"ราว\") เพื่อกันการเอารายงานหลายเวลามาลบกันแล้วรู้จำนวนกลุ่มเล็ก ผลรวมจึงอาจไม่ตรงพอดี";

const hospReport = () => masked((J, base) => {
  const list = J.clinics.filter(c => c.id !== "all"), all = J.clinics.find(c => c.id === "all"), recv = recvOf(), rx = rxWait(J), worst = worstOf(J), { waits, quality } = buildRules(J);
  const kpi = repKpi, chart = unitChart(list), item = r => `<li><strong>${r.title}</strong><br><small>${r.desc}</small></li>`;
  return {
    ...base, file: `NYFlow-ภาพรวมเวลารอ-${base.name}`, title: "ภาพรวมเวลารอทั้ง รพ.", filter: "ทุกหน่วย ทุกประเภทการมา",
    body: `<dl class="rep-kpis">${kpi("รอนานสุด", worst ? mins(worst[2]) : "รอข้อมูล", worst ? `${worst[0]} ช่วง${worst[1]} (ค่ากลาง)` : "ยังมีเวลาไม่ถึง 5 ครั้ง")}
        ${kpi("รับยาใน 120 นาที (ทั้ง รพ.)", recvTxt(recv), `เป้า ≥80% · ${recv ? [`สแกนรับยา ${cnt(recv.n)}`, recvTime(recv)].filter(Boolean).join("<br>") : recvWhy()}`)}
        ${kpi("รอที่ห้องยา (พิมพ์ใบยา → รับยา)", rx.txt, rx.sub)}${kpi("รับบริการทั้งหมด", cnt(all.n), rough ? "ปัดทีละ 5" : "ลงทะเบียนทุกหน่วย")}</dl>
      <section><h2>ลงทะเบียนถึงห้องยา แยกหน่วย</h2><div class="rep-chart">${chart}</div>${REP_KEY} · เทา = ไม่ตัดสินสี</p>
      <table><thead><tr><th>จุดบริการ</th><th>รับบริการ</th><th>ค่ากลาง</th><th>8 ใน 10 ไม่เกิน</th><th>ถึงห้องยาใน 120 นาที</th><th>ช่วงที่รอนานสุด (ค่ากลาง)</th></tr></thead><tbody>${list.map(c => {
        const st = c.overall.regToRx, top = longestOf(c);
        return `<tr><th>${c.label}${c.erRetrospective ? "<small>เวลาอาจรวมเวลาตรวจรักษา</small>" : ""}</th><td>${cnt(c.n)}</td><td>${st.med != null ? mins(st.med) : noStat(c.flow.rxTotal)}</td><td>${st.p80 != null ? mins(st.p80) : "—"}</td><td>${c.erRetrospective ? "ใช้เกณฑ์ ER" : passTxt(c.overall.rx120)}</td><td>${REP_NONE[c.id] || (top ? `${top[0]} ${mins(top[1])}` : "—")}</td></tr>`;
      }).join("")}</tbody></table></section>
      <section><h2>จุดที่รอนาน</h2>${waits.length ? `<ul>${waits.map(item).join("")}</ul>` : "<p>ยังไม่พบจุดที่เกินเกณฑ์ชัดเจน หรือข้อมูลยังไม่ครบ 5 ครั้ง</p>"}<p><small>${LIMIT_TXT}</small></p></section>
      ${quality.length ? `<section><h2>คุณภาพข้อมูล</h2><ul>${quality.map(item).join("")}</ul></section>` : ""}`,
    notes: rough ? [...NOTES, ROUND_NOTE] : NOTES, defs: J.rounded ? [...DEFS, DEF_FEW] : DEFS,
    chart, chartTitle: "ลงทะเบียนถึงห้องยา แยกหน่วย", chartNotes: ["แท่งเข้ม = ค่ากลาง · แท่งอ่อน = 8 ใน 10 ไม่เกิน · เส้นประ = 120 นาที · เทา = ไม่ตัดสินสี", ...NOTES.slice(0, 2)],
    rows: base.partial ? [] : hospRows(J),
  };
});

/** รายงานของหน่วยเดียว ให้หัวหน้าคลินิก ตามประเภทผู้มาที่เลือกบนจอ (OPD) */
const unitReport = id => () => masked((J, base) => {
  const whole = J.clinics.find(c => c.id === id), split = visitType !== "all" && whole.split, c = split ? typeOf(whole, visitType) : whole;
  const caps = J.capabilities || {}, steps = stepsOf(c, caps), top = longestOf(c), pass = c.overall.rx120, rx = c.overall.regToRx, bands = c.bands || [], routes = c.part ? [] : c.routes || [];
  const both = (st, n) => st?.med == null ? noStat(n) : `${mins(st.med)}<small>8 ใน 10 ไม่เกิน ${f(st.p80)}</small>`, ofAll = v => split ? `<br>${whole.label}ทั้งหมด ${v}` : "";
  const chart = barChart(steps.map(x => ({ name: x.whole ? `${x.name} (ทั้ง รพ.)` : x.name, st: x.st, col: BAR_COL[x.cls] || BAR, none: x.none })), `เวลารอแต่ละช่วงของ ${c.label}`, 232);
  const said = x => [x.top ? "<strong>นานสุด</strong>" : "", x.hot ? "<strong>จุดติดตาม</strong>" : "", x.note].filter(Boolean).join(" · ");
  const notes = [NOTES[0], "ค่ากลางแต่ละช่วงมาจากคนที่มีเวลาช่วงนั้น จึงบวกกันไม่ได้ และซักประวัติถึงแพทย์ตรวจเสร็จรวมเวลาที่แพทย์ตรวจด้วย"];
  if (split) notes.push(`${TYPES[visitType][0]} = ${TYPES[visitType][1]}`, "สองกลุ่มอาจมาคนละช่วงเวลาของวัน เวลาที่ต่างกันจึงยังสรุปไม่ได้ว่าเป็นเพราะการนัด");
  if (!caps.hasTimeCols) notes.push("บัญชีฐานข้อมูลยังอ่านเวลาซักประวัติและเวลาตรวจเสร็จไม่ได้ จึงใช้เวลาที่แพทย์บันทึกครั้งแรกแทน");
  if (lowCov(whole.overall.drCov)) notes.push(`มีเวลาแพทย์ตรวจเสร็จเพียง ${passTxt(whole.overall.drCov)} ของทั้งหมด เวลาที่แสดงจึงอาจไม่แทนทุกคน`);
  if (J.countsHidden) notes.push("สัปดาห์นี้ยังไม่จบ จึงซ่อนจำนวนครั้งไว้ก่อน");
  if (rough) notes.push(ROUND_NOTE);
  return {
    ...base, file: `NYFlow-เวลารอ-${id === "10100" ? "OPD" : "NCD"}${split ? `-${visitType}` : ""}-${base.name}`, title: `เวลารอ ${whole.label}`, filter: split ? TYPES[visitType][0] : "ทุกประเภทการมา",
    body: `<dl class="rep-kpis">${repKpi("ช่วงที่รอนานสุด", top ? mins(top[1]) : noStat(c.n), top ? `${top[0]} (ค่ากลาง)` : "ยังมีเวลาไม่ถึง 5 ครั้ง")}
        ${repKpi("ถึงห้องยาใน 120 นาที", passTxt(pass), `ยังไม่รวมรอรับยา${ofAll(passTxt(whole.overall.rx120))}`)}
        ${repKpi("ลงทะเบียนถึงห้องยา", rx.med != null ? mins(rx.med) : noStat(c.flow.rxTotal), `${rx.p80 != null ? `8 ใน 10 ไม่เกิน ${mins(rx.p80)}` : "ค่ากลาง"}${ofAll(whole.overall.regToRx.med != null ? mins(whole.overall.regToRx.med) : "—")}`)}
        ${repKpi("รับบริการ", cnt(c.n), `${rough ? "ปัดทีละ 5" : "จำนวนครั้งที่ลงทะเบียน"}${ofAll(cnt(whole.n))}`)}</dl>
      <section><h2>รอนานที่ช่วงไหน</h2><div class="rep-chart">${chart}</div>${REP_KEY}</p>
      <table class="rep-steps"><thead><tr><th>ช่วง</th><th>ค่ากลาง</th><th>8 ใน 10 ไม่เกิน</th><th>หมายเหตุ</th></tr></thead>${STEP_GROUPS.map((t, g) => `<tbody><tr><th colspan="4">${t}${g === 1 ? ` <small>${STEP_HINT}</small>` : ""}</th></tr>${steps.filter(x => x.g === g).map(x => `<tr><td>${x.name}</td><td>${x.st?.med != null ? mins(x.st.med) : x.none}</td><td>${x.st?.p80 != null ? mins(x.st.p80) : "—"}</td><td>${said(x)}</td></tr>`).join("")}</tbody>`).join("")}</table>
      ${labNote(c)}</section>
      ${bands.length ? `<section><h2>แยกตามเวลาที่มาลงทะเบียน</h2><table><thead><tr><th>ช่วงลงทะเบียน</th><th>รับบริการ</th><th>ลงทะเบียน → ห้องยา</th><th>ถึงห้องยาใน 120 นาที</th></tr></thead><tbody>${bands.map(b => `<tr><th>${BAND_LABEL[b.id]}</th><td>${cnt(b.n)}</td><td>${both(b.regToRx, b.n)}</td><td>${passTxt(b.rx120)}</td></tr>`).join("")}</tbody></table></section>` : ""}
      ${routes.length ? `<section><h2>เปรียบเทียบ 4 เส้นทางบริการ</h2><table><thead><tr><th>เส้นทาง</th><th>รับบริการ</th><th>ซักประวัติ → ตรวจเสร็จ</th><th>ลงทะเบียน → ตรวจเสร็จ</th><th>หลังผล → ตรวจเสร็จ</th></tr></thead><tbody>${routes.map(r => `<tr><th>${ROUTE_LABEL[r.id]}</th><td>${cnt(r.n)}</td><td>${both(r.hxToDr, r.n)}</td><td>${both(r.regToDr, r.n)}</td><td>${both(r.dxAtToDr, r.id === "no_dx" ? 0 : r.n)}</td></tr>`).join("")}</tbody></table></section>` : ""}`,
    notes, defs: [...DEFS.filter((_, i) => i !== 3), ...(J.rounded ? [DEF_FEW] : [])],
    chart, chartTitle: "รอนานที่ช่วงไหน", chartNotes: ["แท่งเข้ม = ค่ากลาง · แท่งอ่อน = 8 ใน 10 ไม่เกิน · เส้นประ = 120 นาที · ส้ม = ถึงเกณฑ์จุดติดตาม · แดง = ค่ากลางเกิน 120 นาที", notes[0], notes[1]],
    rows: base.partial ? [] : unitRows(J, whole, c, steps, bands, routes),
  };
});

function unitRows(J, whole, c, steps, bands, routes) {
  const { VAL } = window.nyflowReport, out = [], [D1, D2, D3] = DEFS.map(x => x[1]), filter = c.part ? TYPES[visitType][0] : "ทุกประเภทการมา", late = NOTES[0];
  const add = (metric, val, of, def, warn = "", part = "", unit = whole.label) => out.push({ from: J.from, until: J.until, part, unit, filter: unit === whole.label ? filter : "ทุกประเภทการมา", metric, val, of, def, warn });
  const time = (metric, st, n, warn, part, unit) => { for (const [q, v, d] of [["ค่ากลาง", st?.med, D1], ["8 ใน 10 ไม่เกิน", st?.p80, D2]]) add(`${metric} (${q})`, VAL.time(v, n), "นาที", d, warn, part, unit); };
  add("รับบริการ", VAL.count(c.n), "ครั้ง", "จำนวนครั้งที่ลงทะเบียน");
  add("ถึงห้องยาใน 120 นาที", VAL.share(c.overall.rx120), "%", D3, late);
  for (const x of steps) {
    if (x.whole && !x.st) add("ลงทะเบียน → รับยาจริง (ค่ากลาง)", ["", recvWhy()], "นาที", D1, "", "", "ห้องยา (ทั้ง รพ.)");
    else time(x.whole ? "ลงทะเบียน → รับยาจริง" : x.g === 2 ? `ลงทะเบียน → ${x.name.replace(/^ถึง/, "")}` : x.name, x.st, x.n, window.nyflowReport.plain(x.note), "", x.whole ? "ห้องยา (ทั้ง รพ.)" : undefined);
  }
  for (const b of bands) {
    const part = `มาลงทะเบียน ${BAND_LABEL[b.id]}`;
    add("รับบริการ", VAL.count(b.n), "ครั้ง", "จำนวนครั้งที่ลงทะเบียน", "", part);
    time("ลงทะเบียน → ห้องยา", b.regToRx, b.n, late, part);
    add("ถึงห้องยาใน 120 นาที", VAL.share(b.rx120), "%", D3, late, part);
  }
  for (const r of routes) {
    const part = `เส้นทาง: ${ROUTE_LABEL[r.id]}`;
    add("รับบริการ", VAL.count(r.n), "ครั้ง", "จำนวนครั้งที่ลงทะเบียน", "", part);
    time("ซักประวัติ → แพทย์ตรวจเสร็จ", r.hxToDr, r.n, "รวมเวลาที่แพทย์ตรวจ", part);
    time("ลงทะเบียน → แพทย์ตรวจเสร็จ", r.regToDr, r.n, "", part);
    if (r.id !== "no_dx") time("หลังผลออก → แพทย์ตรวจเสร็จ", r.dxAtToDr, r.n, "", part);
  }
  return out;
}

function reportBar(make = hospReport) {
  const R = window.nyflowReport;
  if (!R?.info) return "";
  if (scope === "custom") {
    if (!CUSTOM?.journey) return "";
    if (CUSTOM?.full?.user && !CUSTOM_PUB) return '<p class="mut">โหมดเลขเต็ม: ปิดการส่งออกไว้ชั่วคราวจนกว่าจะโหลดชุดปกปิดได้</p>';
    const fullNote = CUSTOM?.full?.user ? " · โหมดเลขเต็ม: ไฟล์ส่งออกยังเป็นแบบปกปิดเสมอ" : "";
    const p0 = CUSTOM.period;
    if (p0?.partial) return R.bar(make, ["pdf"], `ช่วงนี้ยังไม่จบ ออกได้เฉพาะ PDF และยอดปัดทีละ 5${fullNote}`);
    return R.bar(make, ["pdf", "csv", "png"], `ใช้ช่วงที่เลือก ${dFull(p0.from)}${p0.from === p0.until ? "" : ` ถึง ${dFull(p0.until)}`}${fullNote}`);
  }
  const src = D_PUB || D, W = src?.week;
  if (D?.full?.user && !D_PUB) return '<p class="mut">โหมดเลขเต็ม: ปิดการส่งออกไว้ชั่วคราวจนกว่าจะโหลดชุดปกปิดได้</p>';
  const fullNote = D?.full?.user ? " · โหมดเลขเต็ม: ไฟล์ส่งออกยังเป็นแบบปกปิดเสมอ" : "";
  if (scope === "today") return R.bar(make, ["pdf"], `วันนี้ยังไม่ครบวัน ออกได้เฉพาะ PDF และยอดปัดทีละ 5${fullNote}`);
  return W ? R.bar(make, ["pdf", "csv", "png"], `ใช้สัปดาห์ที่จบแล้ว ${dFull(W.from)} ถึง ${dFull(W.until)}${fullNote}`) : "";
}

function draw() {
  const J = scope === "today" ? D?.today : scope === "week" ? D?.week : CUSTOM?.journey;
  const tv = document.body.classList.contains("tv");
  rough = J?.rounded === true;
  document.body.classList.toggle("tv-board", tv);
  syncNav(J);
  if (tv) $("pageTitle").textContent = `เวลารอทั้ง รพ. · ${scope === "today" ? "วันนี้" : scope === "week" ? "สัปดาห์ล่าสุดที่จบแล้ว" : "ช่วงที่เลือก"}`;
  document.body.classList.toggle("cmp", view === "cmp" && !tv); // หน้านี้เลือกช่วงเอง จึงซ่อนปุ่มวันนี้/สัปดาห์
  if (view === "cmp" && !tv) return window.nyflowCompare?.show($("view"));
  if (!J) {
    $("view").innerHTML = scope === "custom"
      ? '<div class="card"><h2>เลือกวันที่ สัปดาห์ หรือเดือนที่ต้องการดู</h2><p class="mut">เลือกวันที่ สัปดาห์ หรือเดือนด้านบนแล้วกด «ดูข้อมูล» ระบบจะดึงข้อมูลจากฐานสำรองมาแสดง</p></div>'
      : '<div class="card"><h2>ยังไม่มีข้อมูลเส้นทางผู้ป่วย</h2><p class="mut">ระบบจะแสดงผลอัตโนมัติเมื่อดึงยอดรวมรอบถัดไปสำเร็จ (หรือลองสลับดูช่วงอื่น)</p></div>';
    return;
  }
  const span = spanLabel(J);
  const caps = J.capabilities || {};
  const all = J.clinics.find(x => x.id === "all") || J.clinics[0];
  const opd = J.clinics.find(x => x.id === "10100");
  const ncd = J.clinics.find(x => x.id === "c0100");
  const er = J.clinics.find(x => x.id === "20100");

  const fullUser = scope === "custom" ? CUSTOM?.full?.user : D?.full?.user;
  const isFull = J.full === true && Boolean(fullUser);
  const fullBanner = isFull && !tv
    ? `<div class="full-banner"><strong>โหมดเลขเต็ม (ผู้มีสิทธิ์: ${esc(fullUser)})</strong> · แสดงจำนวนจริงและเวลารอทุกกลุ่มโดยไม่ซ่อนกลุ่มเล็ก 1–4 · กลุ่มน้อยกว่า 10 รายติดป้าย «ข้อมูลน้อย» · ไฟล์รายงานที่ส่งออกยังเป็นแบบปกปิดเสมอ</div>`
    : "";
  const emptyBanner = J.empty === true && !tv ? '<div class="msg warn"><strong>ช่วงนี้ไม่มีรายการลงทะเบียน (0 ครั้ง)</strong></div>' : "";
  const capBanner = !caps.hasTimeCols
    ? '<div class="msg warn"><strong>โหมดสิทธิ์พื้นฐาน (v1.1.0):</strong> บัญชีฐานข้อมูลยังไม่ได้เพิ่มสิทธิ์คอลัมน์ <code>ovst.nrxtime/drxtime</code>, <code>lbbk.senddate/sendtime/srvdate/srvtime/approvedate</code> และ <code>xryrqt.rqttime</code> จึงแสดงเส้นทางและเวลาจาก <code>ovstdr.srvdttm</code> ก่อน (เป็นเวลาที่แพทย์บันทึกครั้งแรก ไม่ใช่ตรวจเสร็จ และช่วงหลังผลตรวจถึงแพทย์ของ ER จะยังไม่แสดง) เมื่อ IT รันเพิ่มสิทธิ์ 3 บรรทัดระบบจะปลดล็อกครบอัตโนมัติ</div>'
    : "";

  let html = "";

  if (tv) {
    html = tvBoard(J, span);
  } else if (view === "hosp") {
    const recv = recvOf(), worst = worstOf(J), rx = rxWait(J), { waits, quality } = buildRules(J);
    html = `
      ${capBanner}${reportBar()}
      <div class="kpis lead">
        <div class="kpi navy"><span>รอนานสุด${scope === "today" ? "วันนี้" : scope === "week" ? "ในสัปดาห์" : "ช่วงที่เลือก"}</span><b>${worst ? mins(worst[2]) : "รอข้อมูล"}</b><small>${worst ? `<strong>${worst[0]}</strong> ช่วง${worst[1]} (ค่ากลาง)` : "ยังมีเวลาไม่ถึง 5 ครั้ง"}</small></div>
        <div class="kpi ${passClsOf(recv)}"><span>รับยาใน 120 นาที (ทั้ง รพ.)</span><b>${recvTxt(recv)}</b><small>เป้า ≥80% · ${recv ? `สแกนรับยา ${cnt(recv.n)}${recvTime(recv) ? `<br>${recvTime(recv)}` : ""}` : recvWhy()}</small></div>
        <div class="kpi"><span>รอที่ห้องยา (พิมพ์ใบยา → รับยา)</span><b>${rx.txt}</b><small>${rx.sub}</small></div>
        <div class="kpi"><span>รับบริการทั้งหมด</span><b>${cnt(all.n)}</b><small>${span}</small></div>
      </div>
      <div class="card">
        <div class="head"><h2>ลงทะเบียนถึงห้องยา แยกหน่วย</h2><span class="mut">ยังไม่รวมรอรับยา เวลาจริงจะนานกว่านี้</span></div>
        ${unitTable(J)}
        <p class="mut">"รอนานสุด" เทียบเฉพาะ OPD, NCD และห้องยา เพราะเวลา ER อาจรวมเวลาตรวจรักษา ไตเทียมอยู่นานเพราะการรักษา และหน่วยอื่นรวมหลายคลินิกที่ทำงานต่างกัน</p>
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
    html = capBanner + reportBar(unitReport("10100")) + neckLine(caps) + unitView(opd, span, caps);
  } else if (view === "ncd" && ncd) {
    html = capBanner + reportBar(unitReport("c0100")) + neckLine(caps) + unitView(ncd, span, caps);
  } else if (view === "er" && er) {
    const out = er.flow.outcomes || {}, link = erLinkOf(), main = linkMain(link);
    html = `
      ${main ? "" : ER_NOTE}
      ${erLinkCard(link, isFull, span, er)}
      ${main ? ER_NOTE : `<div class="kpis">
        <div class="kpi teal"><span>รับบริการ ER (${scope === "today" ? "วันนี้" : scope === "week" ? "ทั้งสัปดาห์" : "ช่วงที่เลือก"})</span><b>${cnt(er.n)}</b><small>${span}</small></div>
        <div class="kpi"><span>กลับบ้าน (ovstost=1)</span><b>${cnt(out.home ?? 0)}</b><small>${p(out.home ?? 0, er.n)}</small></div>
        <div class="kpi"><span>นอน รพ. (ovstost=4)</span><b>${cnt(out.admit ?? 0)}</b><small>${p(out.admit ?? 0, er.n)}</small></div>
        <div class="kpi"><span>ส่งต่อ (ovstost=3)</span><b>${cnt(out.refer ?? 0)}</b><small>${p(out.refer ?? 0, er.n)}</small></div>
      </div>`}
      <div class="card">
        <div class="head"><h2>เวลาใน ER จาก HiWin</h2>${ER_TAG}</div>
        ${stepsHTML(er, caps)}
        ${drRecordHTML(er)}
      </div>
      ${stampHTML(er, caps)}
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
          ["สูตร ER", "จุดเริ่ม → จุดจบ", "สถานะตอนนี้"],
          [
            ["<strong>ESI Time-to-Doctor</strong>", "มาถึง → คัดกรอง/พบแพทย์ (L1 ≤4, L2 ≤10, L3 ≤30 นาที)", `${NOT_YET} ไม่มีเวลาที่แพทย์เริ่มตรวจ${link?.on ? " Link วัดได้เฉพาะลงทะเบียนถึงคัดกรอง" : ""}`],
            ["<strong>ED LOS</strong>", "มาถึง → จำหน่าย (Admit / Refer / กลับบ้าน ≤240 นาที)", link?.on ? '<span class="pill">วัดจาก NYFlow Link</span>' : `${NOT_YET} ต้องเปิดใช้ NYFlow Link ก่อน`],
            ["<strong>20-70-30 (K-Chart)</strong>", "มาถึง→เข้า ER (20) · เข้า ER→สั่งยา/Admit (70) · สั่งยา→ห้องยา/ส่งต่อ (30)", '<span class="pill warn">ยังไม่ได้วัด</span> หน้านี้ยังไม่คำนวณ แยกไว้เทียบ K-Chart'],
            ["<strong>20-70-30 (สธ. 2570)</strong>", "มาถึง→แพทย์ (20) · แพทย์→ผล Lab/XR ครบ (70) · ผลครบ→ออก ER (30)", `${NOT_YET} ไม่มีเวลาที่แพทย์เริ่มตรวจ แยกไว้ตามนโยบาย สธ. 2570`],
          ]
        )}
        <p class="mut">ชื่อ จุดเริ่ม จุดจบ และเป้าในตารางนี้ยังรอเจ้าของตัวชี้วัดยืนยัน</p>
      </div>`;
  } else if (view === "support") {
    const rx = rxWait(J), recv = recvOf();
    html = `
      ${capBanner}
      <div class="card">
        <div class="head"><h2>รอที่ห้องยา${scope === "today" ? "วันนี้" : scope === "week" ? " สัปดาห์ล่าสุดที่จบแล้ว" : " ช่วงที่เลือก"}</h2><a href="/details">ดูสแกนย้อนหลัง</a></div>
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
    const part = fc.parts?.find(x => x.id === flowPart), quiet = calm(fc);
    if (!part) flowPart = "";
    const why = fc.erRetrospective ? "ไม่ให้สี เพราะเวลา ER อาจรวมเวลาตรวจรักษา" : fc.id === "z0200" ? "ไม่ให้สี เพราะไตเทียมอยู่นานเพราะการรักษา ไม่ใช่การรอ" : "ไม่ให้สี เพราะรวมหลายคลินิกที่ทำงานต่างกัน";
    const busy = fc.heatmap.filter(x => x.n !== 0 && x.n !== -3).map(x => x.h), h0 = Math.min(6, ...busy), h1 = Math.max(20, ...busy); // ชั่วโมงที่มีคนต้องเห็นครบ
    const hours = fc.heatmap.filter(x => x.h >= h0 && x.h <= h1), hh = h => String(h).padStart(2, "0") + ":00";
    html = `
      ${capBanner}
      <div class="head" style="margin-bottom:12px">
        <div class="seg" id="flowClinSeg" role="group" aria-label="เลือกหน่วย">${J.clinics.filter(x => x.id !== "all").map(x => `<button type="button" data-clin="${x.id}" aria-pressed="${x.id === fc.id}">${x.label}</button>`).join("")}</div>
        ${part ? "" : `<div class="seg" id="flowModeSeg" role="group" aria-label="เลือกแบบผัง">
          <button type="button" data-mode="stations" aria-pressed="${flowMode === "stations"}">ผังจุดบริการ รพ.</button>
          <button type="button" data-mode="sankey" aria-pressed="${flowMode === "sankey"}">4 เส้นทาง</button>
          <button type="button" data-mode="neck" aria-pressed="${flowMode === "neck"}">คอขวดตามเวลา</button>
        </div>`}
      </div>
      ${fc.parts ? partSeg(fc) : ""}
      ${part ? partView(part, isFull, caps) : flowMode === "neck" ? '<div id="neckView"></div>' : `
      ${fc.erRetrospective ? ER_NOTE : ""}
      ${fc.parts ? `<div class="card"><div class="head"><h2>${fc.label} แยกคลินิก</h2><span class="mut">ยังไม่รวมรอรับยา</span></div>${partsTable(fc, isFull)}</div>` : ""}
      <div class="card">
        <div class="head"><h2>${flowMode === "stations" ? `ผังจุดบริการ รพ. (${fc.label})` : `เส้นทางผู้ป่วย 4 แบบ (${fc.label})`}</h2><span class="pill">${flowMode === "stations" ? quiet ? "ไม่ตัดสินสีสำหรับหน่วยนี้" : "ลูกศรแดง = จุดติดตาม" : "นับตามขั้นที่มีบันทึกจริง"}</span></div>
        ${flowMode === "stations" ? `${drawStations(fc)}${quiet ? (fc.erRetrospective ? "" : `<p class="mut">${why}</p>`) : `<p class="mut">${LIMIT_TXT}</p>`}` : drawSankey(fc)}
      </div>
      <div class="card">
        <div class="head"><h2>รายชั่วโมงที่มาลงทะเบียน ${hh(h0)}–${hh(h1)} น. (${fc.label})</h2><small class="mut">${fc.bottlenecks?.peakHour != null ? `มามากสุด ${hh(fc.bottlenecks.peakHour)} น. (${cnt(fc.bottlenecks.peakN)})${fc.bottlenecks.peakFew ? ' <span class="pill warn">ข้อมูลน้อย (&lt;5)</span>' : ""}` : ""}</small></div>
        <p class="mut">เวลาในช่อง = ค่ากลางถึงห้องยา ยังไม่รวมรอรับยา${isFull ? " · * = ข้อมูลน้อยกว่า 10 ครั้ง" : ""}${quiet ? ` · ${why}` : " · เขียว &lt;75 · เหลือง 75–120 · แดง &gt;120 นาที"}</p>
        <div class="hm-grid">
          ${hours.map(x => `<div class="hm-cell ${heatLevel(quiet ? null : x.regToRx.med)}"><div>${hh(x.h)} น.</div><b>${cnt(x.n)}</b><small>${fmtCompact(x.regToRx, x.n)}</small></div>`).join("")}
        </div>
      </div>`}`;
  } else if (view === "audit") {
    const qFmt = q => q ? `${f(q.ok)} / ${f(q.missing)} / ${f(q.negative)} / ${f(q.overMax)}` : "—";
    const qualityCard = isFull ? `<div class="card">
        <div class="head"><h2>แยกสาเหตุที่ไม่มีเวลาตรวจ (โหมดเลขเต็ม)</h2><span class="pill plain">ครบ / ไม่บันทึก / ติดลบ / เกิน 8 ชม.</span></div>
        ${table(
          ["กลุ่มคลินิก", "ซักประวัติ", "ตรวจเสร็จ", "ถึงห้องยา (ที่มีใบยา)", "แล็บ", "เอกซเรย์", "เอกซเรย์ไม่ถึง 5 นาที"],
          J.clinics.filter(x => x.id !== "all").map(x => [
            unitName(x),
            qFmt(x.quality?.regToHx),
            qFmt(x.quality?.regToDr),
            qFmt(x.quality?.regToRx),
            qFmt(x.quality?.lab),
            qFmt(x.quality?.xr),
            x.xr?.zeroToFour ? passTxt(x.xr.zeroToFour) : "—",
          ])
        )}
        <p class="mut">ตัวเลขในแต่ละช่องเรียงตามลำดับ: มีเวลาปกติ / ไม่ได้บันทึกเวลา / เวลาติดลบ (ผิดลำดับ) / เกิน 8 ชั่วโมง · เอกซเรย์อิงวันลงทะเบียนเนื่องจากตารางไม่มีสิทธิ์อ่านวันที่</p>
      </div>` : "";
    html = `
      ${capBanner}
      <div class="card">
        <div class="head"><h2>ตรวจสอบคุณภาพข้อมูลทุกกลุ่มคลินิก (Data Audit)</h2><span class="pill plain">⚠ = ความครบต่ำกว่า 80%</span></div>
        ${table(
          ["กลุ่มคลินิก", "ครั้ง", "ซักประวัติครบ", "ตรวจเสร็จครบ", "มีเวลาแล็บครบ", "แล็บไม่ถึง 5 นาที", "เอกซเรย์ครบ"],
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
      ${qualityCard}
      <div class="card">
        <div class="head"><h2>สถานะสิทธิ์ฐานข้อมูลและหลักความเป็นส่วนตัว</h2><span class="pill ${caps.hasTimeCols ? "good" : "warn"}">${caps.hasTimeCols ? "สิทธิ์ครบเต็มรูปแบบ" : "โหมดสิทธิ์พื้นฐาน v1.1.0"}</span></div>
        <p class="mut">• คอลัมน์เวลาซักประวัติ/ตรวจเสร็จ (<code>ovst.nrxtime/drxtime</code>): <strong>${caps.hasTimeCols ? "พร้อมใช้งาน" : "รอ IT เพิ่มสิทธิ์ 3 บรรทัด"}</strong><br>
        • วันที่/เวลาห้องแล็บ (<code>lbbk</code>) และคำขอเอกซเรย์ (<code>xryrqt.rqttime</code>): <strong>${caps.hasLabDates && caps.hasXrReq ? "พร้อมใช้งาน" : "รอ IT เพิ่มสิทธิ์"}</strong><br>
        • มาตรฐานความปลอดภัย: Zero-PII (ไม่มี HN/VN/ชื่อบุคคล) · ${isFull ? "กำลังแสดงโหมดเลขเต็มรายบุคคล (บันทึกประวัติการเข้าดู) · จอรวมและไฟล์ส่งออกยังซ่อนกลุ่ม &lt;5 ตามกติกาเดิม" : 'ซ่อนกลุ่มเล็ก &lt;5 และซ่อนหรือปัดยอดอื่น ("ซ่อน", "ราว") ที่ใช้ลบย้อนหากลุ่มเล็กได้ · ช่องเวลาที่เป็น "—" หรือ "ไม่ถึง 5" อาจหมายถึงไม่มีข้อมูลหรือซ่อนกลุ่มเล็ก'} · ใช้เฉพาะค่ากลาง · P25–P75 · P80</p>
      </div>`;
  }

  $("view").innerHTML = fullBanner + emptyBanner + (J.countsHidden && !tv ? '<div class="msg warn"><strong>สัปดาห์นี้ยังไม่จบ</strong> หน้านี้แสดงเฉพาะเวลารอ จำนวนครั้งจะแสดงหลังจันทร์ 06:00 น. เพื่อกันการเอายอดหลายวันมาลบกันแล้วรู้กลุ่มเล็ก ดูจำนวนรายวันได้ที่หน้าภาพรวม</div>' : rough && !tv ? `<p class="mut">ยอด${scope === "today" ? "วันนี้" : "ช่วงนี้"}ปัดทีละ 5 ผลรวมจึงอาจไม่ตรงกัน เวลารอไม่ได้ปัด · 0–4 คือไม่มีเลยหรือมี 1–4 ครั้ง</p>` : "") + html;

  if (window.nyflowNeck && !tv && (view === "flow" || view === "opd" || view === "ncd")) {
    const at = $("neckView"), line = $("neckLine");
    if (at) window.nyflowNeck.show(at, { ...neckPeriod(J), clinic: flowClinic, noTime: !caps.hasTimeCols });
    if (line) window.nyflowNeck.line(line, { ...neckPeriod(J), clinic: view === "opd" ? "10100" : "c0100", open: openNeck });
  }

  // วาดใหม่แล้วแป้นพิมพ์ต้องอยู่ที่ปุ่มเดิม และจำหน่วยไว้ในที่อยู่หน้าเว็บ เปิดใหม่จึงได้หน่วยเดิม
  const pick = (seg, attr, set) => $(seg)?.querySelectorAll(`button[data-${attr}]`).forEach(btn => {
    btn.addEventListener("click", () => {
      set(btn.dataset[attr]);
      history.replaceState(null, "", `#flow/${flowClinic}${flowPart ? `/${flowPart}` : flowMode === "neck" ? "/neck" : ""}`);
      draw();
      $(seg)?.querySelector('[aria-pressed="true"]')?.focus();
    });
  });
  pick("flowClinSeg", "clin", v => { flowClinic = v; flowPart = ""; });
  pick("partSeg", "part", v => { flowPart = v; });
  pick("flowModeSeg", "mode", v => { flowMode = v; });
  $("typeSeg")?.querySelectorAll("button[data-type]").forEach(btn => {
    btn.addEventListener("click", () => {
      visitType = btn.dataset.type;
      draw();
      $("typeSeg")?.querySelector('[aria-pressed="true"]')?.focus(); // วาดใหม่แล้วแป้นพิมพ์ต้องอยู่ที่เดิม
    });
  });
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
  const full = window.nyflowFull;
  const wantFull = Boolean(full?.isActive());
  try {
    let jUrl = wantFull ? "/api/full/journey" : "/api/journey";
    let dUrl = wantFull ? "/api/full/data" : "/api/data";
    let [jRes, dRes] = await Promise.all([
      fetch(jUrl, { cache: "no-store" }),
      fetch(dUrl, { cache: "no-store" }).catch(() => null),
    ]);
    if (jRes.status === 401 && wantFull) {
      full?.expire();
      jUrl = "/api/journey"; dUrl = "/api/data";
      [jRes, dRes] = await Promise.all([
        fetch(jUrl, { cache: "no-store" }),
        fetch(dUrl, { cache: "no-store" }).catch(() => null),
      ]);
    }
    if (!jRes.ok) throw new Error(jRes.status);
    D = await jRes.json();
    if (D.full) full?.syncSession(D.full); else full?.syncAvailable(D.fullAvailable);
    if (window.nyflowReport) window.nyflowReport.info = D.report;
    // โหลดสแกนไม่ได้ต้องไม่ใช้เลขเก่าต่อ และต้องไม่บอกว่ายังไม่ได้เปิดสแกน
    SCAN = dRes?.ok ? (await dRes.json().catch(() => null))?.scan || null : null;
    if (D.full) {
      // โหลดชุดปกปิดไว้สำหรับส่งออกรายงานเท่านั้น เพื่อไม่ให้เลขเต็มหลุดไปใน PDF/CSV/PNG
      const [pj, pd] = await Promise.all([
        fetch("/api/journey", { cache: "no-store" }).catch(() => null),
        fetch("/api/data", { cache: "no-store" }).catch(() => null),
      ]);
      D_PUB = pj?.ok ? await pj.json().catch(() => null) : null;
      SCAN_PUB = pd?.ok ? (await pd.json().catch(() => null))?.scan || null : null;
    } else {
      D_PUB = D;
      SCAN_PUB = SCAN;
    }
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
      history[next === readHash() ? "replaceState" : "pushState"](null, "", `#${next}`); // ให้ปุ่มย้อนกลับพากลับเมนูเดิม
      window.nyflowShell?.setNav(false);
      draw();
    }
  });
});

window.addEventListener("hashchange", () => {
  view = readHash();
  draw();
});

async function loadCustom(query) {
  const q = query || window.nyflowPeriod?.query();
  if (!q) return;
  const reqId = ++customReq;
  const full = window.nyflowFull;
  const wantFull = Boolean(full?.isActive());
  window.nyflowPeriod?.setBusy(true, "กำลังดึงข้อมูล...");
  try {
    let jUrl = wantFull ? `/api/full/period/journey?${q}` : `/api/period/journey?${q}`;
    let dUrl = wantFull ? `/api/full/period/data?${q}` : `/api/period/data?${q}`;
    let [jRes, dRes] = await Promise.all([
      fetch(jUrl, { cache: "no-store" }),
      fetch(dUrl, { cache: "no-store" }).catch(() => null),
    ]);
    if (jRes.status === 401 && wantFull) {
      full?.expire();
      jUrl = `/api/period/journey?${q}`; dUrl = `/api/period/data?${q}`;
      [jRes, dRes] = await Promise.all([
        fetch(jUrl, { cache: "no-store" }),
        fetch(dUrl, { cache: "no-store" }).catch(() => null),
      ]);
    }
    const body = await jRes.json().catch(() => ({}));
    if (reqId !== customReq) return;
    if (!jRes.ok) {
      window.nyflowPeriod?.setBusy(false, body.error || "ดึงข้อมูลช่วงที่เลือกไม่ได้", true);
      return;
    }
    CUSTOM = body;
    if (body.full) full?.syncSession(body.full); else full?.syncAvailable(body.fullAvailable);
    if (window.nyflowReport && body.report) window.nyflowReport.info = body.report;
    CUSTOM_SCAN = dRes?.ok ? (await dRes.json().catch(() => null))?.scan || null : null;
    if (body.full) {
      const [pj, pd] = await Promise.all([
        fetch(`/api/period/journey?${q}`, { cache: "no-store" }).catch(() => null),
        fetch(`/api/period/data?${q}`, { cache: "no-store" }).catch(() => null),
      ]);
      if (reqId !== customReq) return;
      CUSTOM_PUB = pj?.ok ? await pj.json().catch(() => null) : null;
      CUSTOM_SCAN_PUB = pd?.ok ? (await pd.json().catch(() => null))?.scan || null : null;
    } else {
      CUSTOM_PUB = CUSTOM;
      CUSTOM_SCAN_PUB = CUSTOM_SCAN;
    }
    window.nyflowPeriod?.setBusy(false, body.fetchedAt ? `ดึงเมื่อ ${body.fetchedAt.slice(11)} น.` : "");
    if (scope === "custom") { banner(); draw(); }
  } catch {
    if (reqId === customReq) window.nyflowPeriod?.setBusy(false, "ติดต่อเซิร์ฟเวอร์ไม่ได้ ลองใหม่อีกครั้ง", true);
  }
}

function setScope(next) {
  scope = next;
  $("tToday")?.setAttribute("aria-pressed", String(next === "today"));
  $("tWeek")?.setAttribute("aria-pressed", String(next === "week"));
  $("tCustom")?.setAttribute("aria-pressed", String(next === "custom"));
  if (next === "custom") {
    window.nyflowPeriod?.show();
    if (!CUSTOM) loadCustom();
    else draw();
  } else {
    window.nyflowPeriod?.hide();
    draw();
  }
}

$("tToday").addEventListener("click", () => setScope("today"));
$("tWeek").addEventListener("click", () => setScope("week"));
$("tCustom")?.addEventListener("click", () => setScope("custom"));
window.nyflowPeriod?.onSubmit(q => { if (scope !== "custom") setScope("custom"); loadCustom(q); });

$("tvBtn")?.addEventListener("click", draw); // shell.js สลับ class ก่อนแล้ว

view = readHash();
window.nyflowFull?.onChange(() => { if (scope === "custom") loadCustom(); load(); });
Promise.resolve(window.nyflowFull?.ready).finally(() => load());
setInterval(load, 60000);
})();
