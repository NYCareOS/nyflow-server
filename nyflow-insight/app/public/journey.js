(() => {
const $ = i => document.getElementById(i);
const f = n => n === null || n === undefined ? "—" : n === -2 ? "ซ่อน" : n < 0 ? "&lt;5" : n.toLocaleString("en-US");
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
const passBar = x => x?.pct == null ? `<span class="mut">${passTxt(x)}</span>` : `<span class="bar-wrap"><span class="bar-bg"><span class="bar-fill" style="width:${Math.min(100, x.pct)}%;background:${passCol(x)}"></span></span><b>${passTxt(x)}</b></span>`;

// เวลารับยาจริงจากคนที่สแกนที่ห้องยา มีเฉพาะยอดทั้ง รพ. แยกจุดบริการไม่ได้
const recvOf = () => SCAN?.receive?.[live ? "today" : "week"] || null;
const recvTxt = r => r ? passTxt(r) : "รอสแกน";
const recvWhy = () => !SCAN || SCAN.state === "off" ? "ยังไม่ได้เปิดสแกนที่ห้องยา" : "สแกนรับยายังไม่ถึง 5 ครั้งต่อวัน";
const recvTime = r => [["P50", r.med], ["P80", r.p80]].filter(x => x[1] != null).map(([k, v]) => `${k} ${f(v)} น.`).join(" · ");

function bnFlags(c) {
  const drHot = (c.overall.hxToDr.med ?? 0) >= 50 || (c.overall.regToDr.med ?? 0) >= 90;
  const labSlow = (c.lab.geFive.med ?? 0) >= 45;
  const postLabSlow = (c.bottlenecks?.postLabMed ?? 0) >= 25;
  const labHot = labSlow || postLabSlow;
  const labCause = postLabSlow && !labSlow ? "หลังผลรอแพทย์" : labSlow && postLabSlow ? "แล็บ + หลังผล" : labSlow ? "แล็บ ≥45 น." : "";
  return { drHot, labSlow, postLabSlow, labHot, labCause };
}

const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const dt = s => new Date(s.slice(0, 10) + "T00:00:00Z");
const dFull = s => `${dt(s).getUTCDate()} ${MO[dt(s).getUTCMonth()]} ${dt(s).getUTCFullYear() + 543}`;
const when = s => `${dFull(s)} ${s.slice(11)} น.`;

const VIEWS = {
  hosp: ["ภาพรวมเวลารอทั้ง รพ.", "เทียบ OPD · NCD · ER ในหน้าเดียว"],
  opd: ["OPD ทั่วไป", "ขั้นตอนรอ · คอขวดเช้า · 4 เส้นทาง"],
  ncd: ["คลินิก NCD / พิเศษ", "คิวก่อน 08:00 น. · 4 เส้นทางบริการ"],
  er: ["ฉุกเฉิน ER (ESI & LOS)", "แยกวิธีคิด ER · ปลายทาง · สูตร ER"],
  support: ["แล็บ เอกซเรย์ และห้องยา", "lbbk 0–4 vs ≥5 · เอกซเรย์ · HiwinScan"],
  flow: ["ผังการไหล & รายชั่วโมง", "ผังจุดบริการ / Sankey · Heatmap"],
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
  return `<strong>${f(st.med)} น.</strong> <small>(${f(st.p25)}–${f(st.p75)}) · P80 ${f(st.p80)}</small>`;
}

function fmtCompact(st, n) {
  if (st?.med == null) return noStat(n);
  return `${f(st.med)} / P80 ${f(st.p80)} น.`;
}

function fmtDelta(d) {
  if (d === null || d === undefined) return "—";
  return d > 0 ? `+${f(d)} น.` : d < 0 ? `−${f(Math.abs(d))} น.` : "0 น.";
}

function table(h, rows) {
  return `<div class="scroll" tabindex="0"><table><thead><tr>${h.map(x => `<th>${x}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(x => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function covBadge(x) {
  return lowCov(x) ? `<span class="pill bad">${passTxt(x)} ⚠</span>` : x?.pct == null ? `<span class="mut">${passTxt(x)}</span>` : passTxt(x);
}

function stepperHTML(c) {
  const regHx = c.overall.regToHx;
  const hxDr = c.overall.hxToDr;
  const regDr = c.overall.regToDr, regRx = c.overall.regToRx, recv = recvOf();
  const labGe5 = c.lab.geFive;
  const postLab = c.bottlenecks?.postLabMed;
  const pass = c.overall.rx120;
  const { drHot, labHot, labCause } = bnFlags(c);
  const v = st => st?.med != null ? f(st.med) : noStat(c.n);
  const p80 = st => st?.p80 != null ? `P80 ${f(st.p80)} น.` : "รอข้อมูล ≥5";

  return `<div class="stepper">
    <div class="step-item"><div class="step-circle"><b>${v(regHx)}</b><span>นาที</span></div><div class="step-name">ลงทะเบียน → ซักประวัติ</div><div class="step-meta">${p80(regHx)}</div></div>
    <div class="step-arrow">→</div>
    <div class="step-item"><div class="step-circle ${drHot ? "hot" : ""}">${drHot ? '<span class="step-badge">จุดติดตาม</span>' : ""}<b>${v(hxDr)}</b><span>นาที</span></div><div class="step-name">ซักประวัติ → พบแพทย์</div><div class="step-meta">${p80(hxDr)}${regDr.med != null ? `<br>นับจากลงทะเบียน ${f(regDr.med)} น.` : ""}</div></div>
    <div class="step-arrow">→</div>
    <div class="step-item"><div class="step-circle total"><b>${v(regRx)}</b><span>นาที</span></div><div class="step-name">ลงทะเบียน → ห้องยา</div><div class="step-meta">${p80(regRx)}${pass?.pct != null ? `<br>ภายใน 120 น.: ${passTxt(pass)}` : ""}</div></div>
    <div class="step-arrow">→</div>
    <div class="step-item"><div class="step-circle scan"><b>${recvTxt(recv)}</b><span>${recv ? "ใน 120 น." : "ห้องยา"}</span></div><div class="step-name">รับยาจริง (ทั้ง รพ.)</div><div class="step-meta">${recv ? `สแกนรับยา ${f(recv.n)} ครั้ง` : recvWhy()}</div></div>
  </div>
  <div class="lab-branch ${labHot ? "hot" : ""}">
    <strong>แขนงเฉพาะผู้ตรวจแล็บ${labCause ? ` (${labCause})` : ""}:</strong>
    ตรวจแล็บกลุ่ม ≥5 น. <strong>${labGe5.med != null ? f(labGe5.med) + " น." : "—"}</strong> ·
    หลังผลออกรอแพทย์ <strong>${postLab != null ? f(postLab) + " น." : "—"}</strong>
    <div class="mut">ช่วงตรวจแล็บอาจทับกับเวลารอพบแพทย์ ค่ากลางแต่ละช่วงจึงนำมาบวกกันหายอดรวมไม่ได้ · เวลาถึงห้องยายังไม่รวมช่วงรอรับยา · เวลารับยาจริงมาจากคนที่สแกน จึงแยกตามคลินิกไม่ได้</div>
  </div>`;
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

  const regSub = pass?.pct != null ? `ถึงห้องยา ≤120 น.: ${passTxt(pass)}` : "ยอดรวม Zero-PII";
  const hxMain = c.overall.regToHx.med != null ? `P50 ${f(c.overall.regToHx.med)} น.` : noStat(c.n);
  const hxSub = c.overall.regToHx.p80 != null ? `P80 ${f(c.overall.regToHx.p80)} น.` : "รอข้อมูล ≥5";
  const labMain = c.lab.geFive.med != null ? `P50 ${f(c.lab.geFive.med)} น.` : noStat(labN);
  const labSub = c.bottlenecks?.postLabMed != null ? `หลังผลรอแพทย์ ${f(c.bottlenecks.postLabMed)} น.` : `0–4 น. ${passTxt(c.lab.zeroToFour)} · n=${f(labN)}`;
  const xrMain = c.xr.stats.med != null ? `P50 ${f(c.xr.stats.med)} น.` : noStat(xrN);
  const xrSub = c.xr.stats.p80 != null ? `P80 ${f(c.xr.stats.p80)} น. · n=${f(xrN)}` : `n=${f(xrN)} ครั้ง`;
  const drMain = c.overall.hxToDr.med != null ? `P50 ${f(c.overall.hxToDr.med)} น.` : noStat(c.n);
  const drSub = c.overall.regToDr.med != null ? `สะสมถึงแพทย์ ${f(c.overall.regToDr.med)} น.` : `เวลาครบ ${passTxt(c.overall.drCov)}`;
  const rxSub = recv ? "ทั้ง รพ. ใน 120 น." : `ใบยา ${f(c.flow.rxTotal)} ครั้ง`;
  const rxLong = recv ? `ทั้ง รพ. รับยาใน 120 น. · สแกน ${f(recv.n)} ครั้ง` : `${recvWhy()} · พิมพ์ใบยา ${f(c.flow.rxTotal)} ครั้ง`;

  // Editorial Orthogonal SVG (desktop) + accessible vertical station list (mobile <=960px)
  const svg = `<div class="sankey-wrap station-map"><svg viewBox="0 0 960 320" role="img" aria-label="ผังจุดบริการโรงพยาบาลน้ำยืน (${c.label}): ลงทะเบียน ${f(c.n)} ครั้ง ไปซักประวัติ ${hxMain} แยกตรวจแล็บ ${labMain} และเอกซเรย์ ${xrMain} รวมที่ห้องตรวจแพทย์ ${drMain} และรับยาจริง ${recvTxt(recv)}">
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

    ${node(16, 112, 156, 96, "1. ลงทะเบียน", `${f(c.n)} ครั้ง`, regSub)}
    ${node(216, 112, 156, 96, "2. ซักประวัติ", hxMain, hxSub)}
    ${node(424, 12, 168, 84, "3A. ห้องแล็บ (≥5 น.)", labMain, labSub, { hot: labHot, badge: labCause || "จุดติดตาม" })}
    ${node(424, 224, 168, 84, "3B. เอกซเรย์", xrMain, xrSub)}
    ${node(640, 112, 148, 96, "4. ห้องตรวจแพทย์", drMain, drSub, { hot: drHot, badge: "จุดติดตาม" })}
    ${node(824, 112, 124, 96, "5. รับยาจริง", recvTxt(recv), rxSub, { dashed: true })}
  </svg></div>`;

  const mobileList = `<div class="station-list">
    <div class="st-box"><span class="mut">1. ลงทะเบียน</span><b>${f(c.n)} ครั้ง</b><span class="mut">${regSub}</span></div>
    <div class="st-box"><span class="mut">2. ซักประวัติ</span><b>${hxMain}</b><span class="mut">${hxSub}</span></div>
    <div class="st-box ${labHot ? "hot" : ""}"><span class="mut">3A. แขนงห้องแล็บ (≥5 น.)${labCause ? ` · ${labCause}` : ""}</span><b>${labMain}</b><span class="mut">${labSub}</span></div>
    <div class="st-box"><span class="mut">3B. แขนงเอกซเรย์</span><b>${xrMain}</b><span class="mut">${xrSub}</span></div>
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

function buildRules(J) {
  const rules = [], recv = recvOf(), recvCls = passClsOf(recv);
  if (recvCls === "bad" || recvCls === "warn") {
    rules.push({
      sev: recvCls === "bad" ? "high" : "med",
      badge: "ต่ำกว่าเป้า",
      title: `ทั้ง รพ. รับยาใน 120 น. ${passTxt(recv)} (เป้า ≥80%)`,
      desc: `${[recvTime(recv), `จากที่สแกนรับยา ${f(recv.n)} ครั้ง`].filter(Boolean).join(" · ")}`,
    });
  }
  for (const c of J.clinics) {
    if (c.id === "all" || c.erRetrospective) continue;
    const b08 = c.bands.find(b => b.id === "before08");
    if (b08 && rxClsOf(b08.rx120) === "bad") {
      rules.push({
        sev: "high",
        badge: "เร่งด่วน",
        title: `${c.label} มาก่อน 08:00 น. กระจุกหนัก`,
        desc: `ถึงห้องยาใน 120 น. เพียง ${passTxt(b08.rx120)} ทั้งที่ยังไม่รวมรอรับยา (P50 ${f(b08.regToRx.med)} น., n=${f(b08.n)}) · แนะนำเหลื่อมเวลานัดและเจาะเลือดล่วงหน้า`,
      });
    }
    if (c.bottlenecks?.labDeltaHx != null && c.bottlenecks.labDeltaHx >= 25) {
      rules.push({
        sev: "high",
        badge: "คอขวดแล็บ",
        title: `${c.label} สั่งแล็บเพิ่มเวลารอ ${fmtDelta(c.bottlenecks.labDeltaHx)}`,
        desc: c.bottlenecks.postLabMed != null
          ? `หลังผลแล็บออกยังรอพบแพทย์ต่อ P50 ${f(c.bottlenecks.postLabMed)} น. (P80 ${f(c.bottlenecks.postLabP80)} น.)`
          : "เทียบเส้นทางสั่งแล็บอย่างเดียวกับไม่สั่งตรวจ",
      });
    }
    if (lowCov(c.lab.cov) || highFast(c.lab.zeroToFour)) {
      rules.push({
        sev: "med",
        badge: "คุณภาพข้อมูล",
        title: `${c.label}: แล็บ lbbk ครบ ${passTxt(c.lab.cov)} · กลุ่ม 0–4 น. ${passTxt(c.lab.zeroToFour)}`,
        desc: "ควรอ่านเวลาแล็บจากกลุ่ม ≥5 น. เสมอ และทบทวนจุดกดรับสิ่งส่งตรวจใน HiWin",
      });
    }
  }
  const er = J.clinics.find(c => c.erRetrospective);
  if (er) {
    if (lowCov(er.lab.cov)) {
      rules.push({
        sev: "med",
        badge: "คุณภาพข้อมูล",
        title: `ฉุกเฉิน ER: เวลาแล็บ lbbk จับคู่ได้เพียง ${passTxt(er.lab.cov)}`,
        desc: "ข้อมูล ER บันทึกย้อนหลังบ่อย ควรใช้ NYFlow Link ER / HiwinScan ER วัดเวลารอจริง",
      });
    }
  }
  return rules;
}

function unitView(c, span) {
  const pass = c.overall.rx120, over = pass?.over, rx = c.overall.regToRx;
  const passCls = rxClsOf(pass);
  const b08 = c.bands.find(b => b.id === "before08");
  const bn = c.bottlenecks || {};

  return `
    <div class="kpis">
      <div class="kpi ${passCls}"><span>ถึงห้องยาใน 120 น. (ยังไม่รวมรอรับยา)</span><b>${passTxt(pass)}</b><small>มีใบยา ${f(c.flow.rxTotal)} จาก ${f(c.n)} ครั้ง${over > 0 || pass?.bound === 1 ? ` (เกิน 120 น. ${f(over)})` : ""}</small></div>
      <div class="kpi teal"><span>เวลารวมถึงห้องยา (ยังไม่รวมรอรับยา)</span><b>${rx.med != null ? f(rx.med) + " น." : noStat(c.flow.rxTotal)}</b><small>${rx.p80 != null ? `P25–P75: ${f(rx.p25)}–${f(rx.p75)} · P80: ${f(rx.p80)} น.` : span}</small></div>
      <div class="kpi"><span>มาก่อน 08:00 น.</span><b>${b08?.regToRx?.med != null ? f(b08.regToRx.med) + " น." : noStat(b08?.n)}</b><small>${b08?.rx120?.pct != null ? `ถึงห้องยา ≤120 น.: ${passTxt(b08.rx120)} (n=${f(b08.n)})` : `n=${f(b08?.n ?? 0)}`}</small></div>
      <div class="kpi"><span>ภาระเมื่อสั่งแล็บ</span><b>${fmtDelta(bn.labDeltaHx)}</b><small>${bn.postLabMed != null ? `หลังผลออกรอแพทย์ต่อ ${f(bn.postLabMed)} น.` : "รอข้อมูล ≥5 ครั้งต่อเส้นทาง"}</small></div>
    </div>

    <div class="card">
      <div class="head"><h2>ระยะเวลารายขั้นตอน (${c.label})</h2><span class="pill ${lowCov(c.overall.drCov) ? "bad" : ""}">ความครบพบแพทย์ ${passTxt(c.overall.drCov)}</span></div>
      ${stepperHTML(c)}
    </div>

    <div class="two unit-tables">
      <div class="card">
        <div class="head"><h2>ช่วงเวลาลงทะเบียน</h2><span class="pill warn">จัดคิวเช้า</span></div>
        ${table(
          ["ช่วงลงทะเบียน", "ครั้ง", "ลงทะเบียน→ห้องยา", "ถึงห้องยาใน 120 น."],
          c.bands.map(b => [
            `<strong>${BAND_LABEL[b.id]}</strong>`,
            f(b.n),
            fmtStat(b.regToRx, b.n),
            passBar(b.rx120),
          ])
        )}
      </div>
      <div class="card">
        <div class="head"><h2>เปรียบเทียบ 4 เส้นทางบริการ</h2><span class="pill">Median · P80</span></div>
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

let D = null, SCAN = null, live = true, view = "hosp", flowClinic = "10100", flowMode = "stations", offline = false;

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
  syncNav(J);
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

  if (view === "hosp") {
    const recv = recvOf();
    const rxKpi = (name, c) => {
      const s = c?.overall?.rx120, t = c?.overall?.regToRx;
      return `<div class="kpi ${rxClsOf(s)}"><span>${name} ถึงห้องยาใน 120 น.</span><b>${passTxt(s)}</b><small>${t?.med != null ? `P50 ${f(t.med)} น. · P80 ${f(t.p80)} น.` : `ทั้งหมด ${f(c?.n ?? 0)} ครั้ง`}<br>ยังไม่รวมรอรับยา</small></div>`;
    };
    const rules = buildRules(J);
    html = `
      ${capBanner}
      <div class="kpis five">
        <div class="kpi teal"><span>รับบริการทั้งหมด (${live ? "วันนี้" : "7 วัน"})</span><b>${f(all.n)} ครั้ง</b><small>${span} · Zero-PII</small></div>
        <div class="kpi ${passClsOf(recv)}"><span>รับยาใน 120 น. (ทั้ง รพ.)</span><b>${recvTxt(recv)}</b><small>${recv ? `เป้า ≥80% · สแกนรับยา ${f(recv.n)} ครั้ง${recvTime(recv) ? `<br>${recvTime(recv)}` : ""}` : `เป้า ≥80% · ${recvWhy()}`}</small></div>
        ${rxKpi("OPD", opd)}
        ${rxKpi("NCD", ncd)}
        <div class="kpi"><span>ฉุกเฉิน ER</span><b>${f(er?.n ?? 0)} ครั้ง</b><small>แยกวิธีคิดจาก OPD (กดเมนู ER)</small></div>
      </div>
      <p class="mut kpi-note"><strong>เกณฑ์:</strong> ลงทะเบียนถึงรับยาไม่เกิน 120 นาที เป้า ≥80% ของผู้ป่วย · เวลารับยาจริงนับเฉพาะคนที่สแกนที่ห้องยา จึงมีแต่ยอดทั้ง รพ. · รายจุดบริการวัดได้แค่ถึงห้องยา เวลาจริงจะนานกว่านี้</p>
      <div class="card">
        <div class="head"><h2>เปรียบเทียบทุกจุดบริการ (คลิกชื่อหน่วยงานด้านซ้ายเพื่อเจาะลึก)</h2><span class="pill">ถึงห้องยา · Median · P80</span></div>
        ${table(
          ["จุดบริการ", "ครั้ง", "ซักประวัติ→แพทย์", "ลงทะเบียน→ห้องยา", "P80", "ถึงห้องยา ≤120 น.", "แล็บครบ"],
          J.clinics.filter(x => x.id !== "all").map(x => {
            return [
              `<strong>${x.label}</strong>${x.erRetrospective ? ' <span class="pill bad">คีย์ย้อนหลัง</span>' : ""}`,
              f(x.n),
              x.overall.hxToDr.med != null ? `${f(x.overall.hxToDr.med)} น.` : "—",
              x.overall.regToRx.med != null ? `<strong>${f(x.overall.regToRx.med)} น.</strong>` : "—",
              x.overall.regToRx.p80 != null ? `${f(x.overall.regToRx.p80)} น.` : "—",
              x.erRetrospective ? '<span class="mut">ดู ER Mode</span>' : passBar(x.overall.rx120),
              covBadge(x.lab.cov),
            ];
          })
        )}
      </div>
      <div class="card">
        <div class="head"><h2>ประเด็นเร่งด่วนระดับโรงพยาบาล</h2><span class="pill ${rules.some(r => r.sev === "high") ? "bad" : rules.length ? "warn" : "good"}">${rules.length ? `พบ ${rules.length} จุดที่ควรดู` : "ไม่พบจุดเกินเกณฑ์ในช่วงนี้"}</span></div>
        <div class="rules">${rules.length
          ? rules.map(r => `<div class="rule ${r.sev}"><div><strong>${r.title}</strong><div class="mut">${r.desc}</div></div><span class="pill ${r.sev === "high" ? "bad" : "warn"}">${r.badge}</span></div>`).join("")
          : '<div class="mut">ยังไม่พบจุดที่ต่ำกว่าเกณฑ์ชัดเจน หรือข้อมูลยังไม่ครบ 5 ครั้ง</div>'
        }</div>
      </div>`;
  } else if (view === "opd" && opd) {
    html = capBanner + unitView(opd, span);
  } else if (view === "ncd" && ncd) {
    html = capBanner + unitView(ncd, span);
  } else if (view === "er" && er) {
    const out = er.flow.outcomes || {};
    html = `
      <div class="msg bad"><strong>ER Mode (แยกวิธีคิดจาก OPD):</strong> ข้อมูล HiWin ของห้องฉุกเฉินมีการบันทึกย้อนหลัง (Retrospective charting) จึง<strong>ห้ามใช้เวลาลงทะเบียน→แพทย์จาก HiWin แทนเวลารอพบแพทย์จริง</strong> ให้ใช้ <strong>NYFlow Link ER / HiwinScan ER</strong> วัดเวลารอคัดกรองจริง</div>
      <div class="kpis">
        <div class="kpi teal"><span>รับบริการ ER (${live ? "วันนี้" : "7 วัน"})</span><b>${f(er.n)} ครั้ง</b><small>${span}</small></div>
        <div class="kpi"><span>กลับบ้าน (ovstost=1)</span><b>${f(out.home ?? 0)} ครั้ง</b><small>${p(out.home ?? 0, er.n)}</small></div>
        <div class="kpi"><span>นอน รพ. (ovstost=4)</span><b>${f(out.admit ?? 0)} ครั้ง</b><small>${p(out.admit ?? 0, er.n)}</small></div>
        <div class="kpi warn"><span>ส่งต่อ (ovstost=3)</span><b>${f(out.refer ?? 0)} ครั้ง</b><small>${p(out.refer ?? 0, er.n)}</small></div>
      </div>
      <div class="card">
        <div class="head"><h2>1. 4 เส้นทางบริการใน ER (อ้างอิงเฉพาะปริมาณและใบยา)</h2><span class="pill warn">ซ่อนกลุ่ม &lt;5</span></div>
        ${table(
          ["เส้นทาง", "ครั้ง", "สัดส่วน", "พิมพ์ใบยาเข้าห้องยา"],
          er.routes.map(r => [`<strong>${ROUTE_LABEL[r.id]}</strong>`, f(r.n), p(r.n, er.n), f(r.rxN)])
        )}
      </div>
      <div class="card">
        <div class="head"><h2>2. แยกสูตรตัวชี้วัด ER (ห้ามนำมาปนกัน)</h2><span class="pill">ESI · ED LOS · 20-70-30</span></div>
        ${table(
          ["สูตร ER", "จุดเริ่ม → จุดจบ", "แหล่งข้อมูล"],
          [
            ["<strong>ESI Time-to-Doctor</strong>", "มาถึง → คัดกรอง/พบแพทย์ (L1 ≤4, L2 ≤10, L3 ≤30 น.)", "NYFlow Link / HiwinScan ER"],
            ["<strong>ED LOS (ovstost)</strong>", "ลงทะเบียน → จำหน่าย (Admit / Refer / กลับบ้าน ≤240 น.)", "HiWin <code>ovst</code> + <code>ovstost</code>"],
            ["<strong>20-70-30 (K-Chart)</strong>", "มาถึง→เข้า ER (20) · เข้า ER→สั่งยา/Admit (70) · สั่งยา→ห้องยา/ส่งต่อ (30)", "แยกเฉพาะเทียบ K-Chart"],
            ["<strong>20-70-30 (สธ. 2570)</strong>", "มาถึง→แพทย์ (20) · แพทย์→ผล Lab/XR ครบ (70) · ผลครบ→ออก ER (30)", "แยกเฉพาะนโยบาย สธ. 2570"],
          ]
        )}
      </div>`;
  } else if (view === "support") {
    const scanState = SCAN?.state;
    const scanDays = SCAN?.days || [];
    const latestDay = scanDays.length ? scanDays[scanDays.length - 1] : null;
    const rxScan = latestDay?.pharmacy;
    const scanSummary = !SCAN || scanState === "off"
      ? "ยังไม่ได้เปิดตัวรับสแกนห้องยา (ตั้งค่าที่หน้าจัดการกล่องสแกน)"
      : rxScan && rxScan.n >= 5
        ? `วันนี้วัดได้ ${f(rxScan.n)} ครั้ง · ค่ากลาง ${f(rxScan.med)} น. (P25–P75: ${f(rxScan.p25)}–${f(rxScan.p75)} · P80: ${f(rxScan.p80)} น.)`
        : rxScan && rxScan.n > 0
          ? "วันนี้มีรายการสแกนน้อยกว่า 5 ครั้ง (ซ่อนค่าเวลาตามกติกา Zero-PII)"
          : "เปิดตัวรับสแกนแล้ว ยังไม่มีรายการจับคู่ห้องยาในวันนี้";
    html = `
      ${capBanner}
      <div class="card">
        <div class="head"><h2>ห้องแล็บ (<code>lbbk</code>) &amp; เอกซเรย์ (ระดับ <code>vn</code>) แยกตามคลินิก</h2><span class="pill warn">แยก 0–4 น. ออกจาก ≥5 น.</span></div>
        <p class="mut">แสดงสัดส่วนกลุ่ม 0–4 นาที (อาจคีย์รับพร้อมอนุมัติผล) คู่กับค่าสถิติกลุ่ม ≥5 นาทีเสมอ เพื่อไม่ให้เวลาห้องแล็บต่ำกว่าความจริง</p>
        ${table(
          ["คลินิก", "แล็บทั้งหมด", "แล็บครบ", "กลุ่ม 0–4 น.", "แล็บ ≥5 น. (P50 / P80)", "เอกซเรย์ (P50 / P80)"],
          J.clinics.filter(x => x.id !== "all").map(x => {
            return [
              `<strong>${x.label}</strong>`,
              f(x.lab.total),
              covBadge(x.lab.cov),
              fastTxt(x.lab.zeroToFour),
              fmtStat(x.lab.geFive, x.lab.total),
              fmtStat(x.xr.stats, x.xr.total),
            ];
          })
        )}
      </div>
      <div class="msg good"><strong>ห้องยาจริง (HiwinScan):</strong> รอรับยาหลังพิมพ์ใบยา: ${scanSummary} · ลงทะเบียนถึงรับยาใน 120 น.${live ? " วันนี้" : " 7 วัน"}: <strong>${recvOf() ? `${passTxt(recvOf())} จากที่สแกน ${f(recvOf().n)} ครั้ง` : "ยังไม่มีข้อมูลพอ"}</strong> (ไม่ใช้ <code>prtdttm</code> แทนเวลาออกจาก รพ. ดูตารางสแกนย้อนหลังเต็มได้ที่ <a href="/details">ภาพรวมประจำวัน</a>)</div>`;
  } else if (view === "flow") {
    const fc = J.clinics.find(x => x.id === flowClinic) || opd;
    const hours = fc.heatmap.filter(x => x.h >= 6 && x.h <= 20);
    html = `
      ${capBanner}
      <div class="head" style="margin-bottom:12px">
        <div class="seg" id="flowClinSeg">${J.clinics.filter(x => x.id !== "all").map(x => `<button type="button" data-clin="${x.id}" aria-pressed="${x.id === fc.id}">${x.label}</button>`).join("")}</div>
        <div class="seg" id="flowModeSeg">
          <button type="button" data-mode="stations" aria-pressed="${flowMode === "stations"}">ผังจุดบริการ รพ.</button>
          <button type="button" data-mode="sankey" aria-pressed="${flowMode === "sankey"}">Sankey 4 เส้นทาง</button>
        </div>
      </div>
      <div class="card">
        <div class="head"><h2>${flowMode === "stations" ? `ผังจุดบริการ รพ. (${fc.label})` : `เส้นทางการไหล Sankey (${fc.label})`}</h2><span class="pill">${flowMode === "stations" ? "กรอบแดง = จุดที่ควรติดตาม" : "นับตามขั้นที่มีบันทึกจริง"}</span></div>
        ${flowMode === "stations" ? drawStations(fc) : drawSankey(fc)}
      </div>
      <div class="card">
        <div class="head"><h2>Heatmap รายชั่วโมง 06:00–20:00 น. (${fc.label})</h2><small class="mut">สีตามค่ากลางลงทะเบียน→ห้องยา (ยังไม่รวมรอรับยา): เขียว &lt;75 · เหลือง 75–120 · แดง &gt;120 น. · ${fc.bottlenecks?.peakHour != null ? `หนาแน่นสุด ${String(fc.bottlenecks.peakHour).padStart(2, "0")}:00 น. (${f(fc.bottlenecks.peakN)} ครั้ง)` : ""}</small></div>
        <div class="hm-grid">
          ${hours.map(x => `<div class="hm-cell ${heatLevel(x.regToRx.med)}"><div>${String(x.h).padStart(2, "0")}:00</div><b>${f(x.n)} ครั้ง</b><small>${fmtCompact(x.regToRx, x.n)}</small></div>`).join("")}
        </div>
      </div>`;
  } else if (view === "audit") {
    html = `
      ${capBanner}
      <div class="card">
        <div class="head"><h2>ตรวจสอบคุณภาพข้อมูลทุกกลุ่มคลินิก (Data Audit)</h2><span class="pill bad">เตือนอัตโนมัติเมื่อความครบ &lt;80%</span></div>
        ${table(
          ["กลุ่มคลินิก", "ครั้ง", "ซักประวัติครบ", "พบแพทย์ครบ", "แล็บ lbbk ครบ", "แล็บ 0–4 น.", "เอกซเรย์ครบ"],
          J.clinics.filter(x => x.id !== "all").map(x => [
            `<strong>${x.label}</strong>`,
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
        • มาตรฐานความปลอดภัย: Zero-PII (ไม่มี HN/VN/ชื่อบุคคล) · ซ่อนกลุ่มเล็ก &lt;5 และซ่อนหรือปัดยอดอื่น ("ซ่อน", "ราว") ที่ใช้ลบย้อนหากลุ่มเล็กได้ · ใช้เฉพาะ Median · P25–P75 · P80</p>
      </div>`;
  }

  $("view").innerHTML = html;

  const clinSeg = $("flowClinSeg");
  if (clinSeg) {
    clinSeg.querySelectorAll("button[data-clin]").forEach(btn => {
      btn.addEventListener("click", () => { flowClinic = btn.dataset.clin; draw(); });
    });
  }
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
    if (dRes && dRes.ok) {
      const dd = await dRes.json();
      SCAN = dd?.scan || null;
    }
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

view = readHash();
load();
setInterval(load, 60000);
})();
