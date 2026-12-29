(() => {
const $ = i => document.getElementById(i), esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`), f = n => n === -3 ? "0–4" : n === -2 ? "ซ่อน" : n < 0 ? "&lt;5" : n.toLocaleString("en-US"), sum = a => a.reduce((x, y) => x + y, 0);
const activeReport = () => scope === "today" ? D?.today : scope === "week" ? D?.week : CUSTOM?.data;
const activeScan = () => scope === "custom" ? CUSTOM?.scan : D?.scan;
const activeFull = () => scope === "custom" ? CUSTOM?.full : D?.full;
// ยอดที่ server ปัดทีละ 5 มาแล้ว: สัดส่วนที่คิดต่อก็บอกได้แค่ทีละ 5 และเขียน "ราว"
const rough = () => activeReport()?.rounded === true, about = n => (rough() && n > 0 ? "ราว " : "") + f(n);
// ยอดรายวันของสัปดาห์หรือเดือนที่ปัด ส่วนยอดรวมทั้งช่วงเป็นเลขตรง
const dayRough = () => activeReport()?.dayRounded === true;
// ตัวหารของเตียงเป็นจำนวนจริง (top > 100) จึงไม่ปัดเปอร์เซ็นต์ซ้ำอีกชั้น
const p = (a, b, top = 100) => b === -3 ? "—" : a === -3 && b > 0 ? "น้อย" : a < 0 || b < 0 ? "ซ่อน" : !b ? "—" : rough() && a ? `ราว ${top > 100 ? Math.round(100 * a / b) : Math.min(100, Math.max(5, 5 * Math.round(20 * a / b)))}%` : Math.round(100 * a / b) + "%";
const WD = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."], MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const dt = s => new Date(s.slice(0, 10) + "T00:00:00Z"), dShort = s => `${WD[dt(s).getUTCDay()]} ${dt(s).getUTCDate()}`;
const dFull = s => `${dt(s).getUTCDate()} ${MO[dt(s).getUTCMonth()]} ${dt(s).getUTCFullYear() + 543}`, when = s => `${dFull(s)} ${s.slice(11)} น.`;
// quiet: กราฟแท่งแคบ ช่อง 0–4 เว้นว่างแล้วบอกใต้กราฟแทน
const bars = (a, l, quiet) => { const mx = Math.max(...a, 5), z = v => v === -2 ? 5 : Math.max(v, 2); return `<div class="bars">${a.map((v, i) => `<div><span>${quiet && v === -3 ? "" : f(v)}</span><i style="height:${v && v !== -3 ? Math.max(3, Math.round(72 * z(v) / mx)) : 0}%"></i><span>${l[i]}</span></div>`).join("")}</div>`; };
const stack = (a, all, c = ["c0", "c1", "c2", "c3"], t = Math.max(all, sum(a.filter(v => v > 0)))) => `<div class="stack">${all > 0 ? a.map((v, i) => v <= 0 ? "" : `<i class="${c[i]}" style="width:${100 * v / t}%" title="${f(v)} ครั้ง">${v / t >= .09 ? p(v, t).replace("ราว ", "") : ""}</i>`).join("") : ""}${a.some(v => v < 0) ? `<i class="cx">${all === -3 ? "0–4" : activeReport()?.countsHidden ? "ซ่อน" : "จำนวนน้อย"}</i>` : ""}</div>`;
const leg = a => `<div class="leg">${a.map(([c, t]) => `<span><i class="${c}"></i>${t}</span>`).join("")}</div>`;
const PART = { out: "หลังรับบริการไปไหน", wait: "คิว OPD", er: "ER", appt: "วันนัด", admit: "หอผู้ป่วย", disch: "หอผู้ป่วย", census: "หอผู้ป่วย", start: "หอผู้ป่วย", lab: "แล็บ", xr: "เอกซเรย์", img: "เอกซเรย์", rx: "ใบสั่งยา", cash: "ใบเสร็จ", dent: "ทันตกรรม" };
const card = (title, ok, body) => `<div class="card"><h2>${title}</h2>${ok ? body() : '<p class="mut">ดึงข้อมูลส่วนนี้ไม่ได้ในรอบล่าสุด ส่วนอื่นใช้ได้ตามปกติ</p>'}</div>`;
const table = (h, rows) => `<div class="scroll" tabindex="0"><table><thead><tr>${h.map(x => `<th>${x}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(x => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;

// ที่มาของผู้ป่วย ER จาก NYFlow Link: คนละวิธีนับกับ HiWin จึงแสดงแยกบรรทัดและไม่มีผลรวม
let originDrawn = "";
const originBody = (o, er) => `<h2>ผู้ป่วย ER วันนี้: นับแยกสองทาง</h2>
<div class="row"><span>ลงทะเบียน ER <small>(HiWin)</small></span><strong>${er === undefined ? "—" : `${about(er)} ครั้ง`}</strong></div>
${o.ok ? `<div class="row"><span>OPD ส่งเข้า ER <small>(NYFlow Link)</small></span><strong>${about(o.opd)} ราย</strong></div>
<p class="mut">ยังไม่ได้ระบุที่มา ${about(o.unspecified)} ราย · อ่านเมื่อ ${o.at.slice(11)} น.</p>` : '<p class="mut">OPD ส่งเข้า ER: อ่านจาก NYFlow Link ไม่ได้ ส่วนอื่นใช้ได้ตามปกติ</p>'}
<p class="mut"><strong>ห้ามบวกกัน</strong> นับคนละแบบ ผู้ป่วยที่ OPD ส่งมายังเป็น OPD ใน HiWin ยอดของ Link มาจากที่พยาบาลเลือกตอนคัดกรอง จึงอาจน้อยกว่าจริง</p>`;
function drawOrigin(force) {
  const box = $("origin"); if (!box) return;
  const on = scope === "today" && D?.origin?.on === true, html = on ? originBody(D.origin, D.today?.clin.find(c => c.id === "20100")?.n) : "";
  if (force || html !== originDrawn) { originDrawn = html; box.innerHTML = html; box.hidden = !on; }
}

let D = null, CUSTOM = null, scope = "today", clinic = "all", drawn = "", drawnMode = "", offline = false, scanDrawn = "", timer = null, customReq = 0;

// การ์ดผลสแกน: วาดแยกจากส่วนอื่น จึงแสดงได้แม้ดึง HiWin ไม่สำเร็จ และไม่พาส่วนอื่นพัง
const ROOM = { pharmacy: ["ห้องยา", "พิมพ์ใบยาใบล่าสุดถึงสแกนจ่ายยา"], er: ["ER", "ลงทะเบียนถึงสแกนคัดกรองเสร็จ"] };
function scanBody(s) {
  if (!s || s.state === "off") return '<p class="mut">ยังไม่ได้เปิดตัวรับสแกน ส่วนอื่นของหน้านี้ใช้ได้ตามปกติ</p>';
  const note = s.state === "error" ? '<div class="msg bad">ตัวรับสแกนไม่ทำงาน แจ้ง IT กล่องจะเก็บรายการไว้ส่งใหม่เอง</div>'
    : s.state === "degraded" ? '<div class="msg warn">จับคู่เวลากับฐานข้อมูลไม่ได้ชั่วคราว กล่องยังสแกนได้ ตัวเลขอาจยังไม่ครบ</div>' : "";
  const isToday = scope === "today";
  const rooms = s.rooms.filter(r => ROOM[r]), days = scope === "custom" ? s.days : isToday ? s.days.slice(-1) : s.days.slice(0, -1), min = v => v === null ? "ซ่อน" : `${f(v)} นาที`;
  const say = n => (n > 0 && (rough() || dayRough()) ? "ราว " : "") + f(n);
  const left = x => x?.left === undefined || x.left === null ? "—" : x.left === -3 ? "ไม่มีหรือมีน้อย" : x.left < 0 || (x.left > 0 && x.left < 5) ? "ซ่อน" : x.left >= 5 && x.n >= 5 ? `${say(x.left)} (${p(x.left, x.left + x.n)})` : say(x.left);
  const rows = days.flatMap(d => rooms.filter(r => isToday || d[r] && (d[r].n || d[r].left)).map(r => { const x = d[r], name = isToday ? ROOM[r][0] : `${dShort(d.day)} ${ROOM[r][0]}`;
    return [...(!x?.n ? [name, "ยังไม่มี", "—", "—", "—"] : x.n === -3 ? [name, "0–4", "—", "—", "—"] : x.n < 5 ? [name, "&lt;5", "ซ่อน", "ซ่อน", "ซ่อน"] : [name, say(x.n), `<strong>${min(x.med)}</strong>`, `${f(x.p25)}-${min(x.p75)}`, min(x.p80)]), left(x)]; }));
  if (!s.days.length) return note || (scope === "custom" ? '<p class="mut">ยังไม่มีผลสแกนในช่วงที่เลือก</p>' : '<p class="mut">ยังไม่มีข้อมูลจากการสแกน</p>');
  const range = isToday || !s.week ? "" : `<p class="mut">ผลสแกนของวันที่ ${dFull(s.week.from)} ถึง ${dFull(s.week.until)}</p>`;
  return note + range + (rows.length ? table([isToday ? "จุด" : "วันและจุด", "ครั้งที่วัดได้", "ค่ากลาง (Median)", "ช่วงกลาง (P25-P75)", "8 ใน 10 ครั้งไม่เกิน (P80)", "ไม่ได้นำมานับ"], rows) : `<p class="mut">${scope === "custom" ? "ยังไม่มีผลสแกนในช่วงที่เลือก" : "ยังไม่มีผลสแกนของสัปดาห์ที่จบแล้ว"}</p>`)
    + `<p class="mut" style="margin-top:8px">${rooms.map(r => `${ROOM[r][0]}: ${ROOM[r][1]}`).join(" · ")}<br>นับเฉพาะรายการที่สแกนและจับคู่เวลาได้ ไม่ใช่ผู้รับบริการทั้งหมด "ไม่ได้นำมานับ" คือหาใบยาหรือการลงทะเบียนไม่พบ เวลาผิดลำดับ หรือมาหลายครั้งจนบอกไม่ได้ว่าเป็นครั้งไหน${rooms.includes("pharmacy") ? " นิยามของห้องยายังเป็นแบบชั่วคราวจนกว่าจะตรวจกับหน้างาน" : ""}${s.updatedAt ? ` · อัปเดต ${when(s.updatedAt)}` : ""}</p>`;
}
function drawScan(force) {
  let body; try { body = scanBody(activeScan()); } catch { body = '<p class="mut">แสดงผลสแกนไม่ได้ ส่วนอื่นใช้ได้ตามปกติ</p>'; }
  if ($("scan") && (force || body !== scanDrawn)) { scanDrawn = body; $("scan").innerHTML = `<h2>เวลารอจากการสแกน QR</h2>${body}`; }
}

function spanTitle(R) {
  if (scope === "today") return `วันที่ ${dFull(R.from)}`;
  if (scope === "week") return `สัปดาห์ล่าสุดที่จบแล้ว: ${dFull(R.from)} ถึง ${dFull(R.until)}`;
  if (CUSTOM?.period?.kind === "week") {
    const end = new Date(Date.parse(R.from + "T00:00:00Z") + 6 * 864e5).toISOString().slice(0, 10);
    return `สัปดาห์ จ. ${dFull(R.from)} ถึง อา. ${dFull(end)}${CUSTOM.period.partial ? ` · ยังไม่ครบสัปดาห์ (ข้อมูลถึง ${dFull(R.until)})` : ""}`;
  }
  if (CUSTOM?.period?.kind === "month") {
    return `เดือน ${MO[dt(R.from).getUTCMonth()]} ${dt(R.from).getUTCFullYear() + 543} (${dFull(R.from)} ถึง ${dFull(R.until)}${CUSTOM.period.partial ? " · ยังไม่จบเดือน" : ""})`;
  }
  return `วันที่เลือก: ${dFull(R.from)}`;
}

function draw() {
  const R = activeReport();
  if (!R) {
    if (scope === "custom") { $("view").innerHTML = '<p class="mut">เลือกวันที่ สัปดาห์ หรือเดือนด้านบนแล้วกด «ดูข้อมูล»</p>'; return; }
    $("view").innerHTML = `<p>${scope === "today" || !D?.today ? "ยังไม่มีข้อมูล ระบบจะแสดงเองเมื่อดึงสำเร็จ" : "ยังไม่มีข้อมูลของสัปดาห์ที่จบแล้ว ระบบจะแสดงเองเมื่อดึงครบ"}</p>${D ? '<div class="card" id="scan"></div>' : ""}`;
    drawScan(true);
    return;
  }
  const singleDay = R.from === R.until, isToday = scope === "today";
  const cl = id => R.clin.find(c => c.id === id), all = cl("all").n, W = R.wait, q = R.total.wait, started = W && (q === -3 ? q : W[4] === -3 ? q : W[4] < 0 || q < 0 ? -2 : Math.max(0, q - W[4]));
  const bedRows = R.ward ? R.ward.rows.filter(w => w[2]) : [], used = R.ward?.used, beds = sum(bedRows.map(w => w[2]));
  const share = n => n < 0 || all < 1 ? "" : `${p(n, all)} ของทั้งหมด`, span = spanTitle(R);
  const erN = cl("20100").n, ap = R.total.appt, fullInfo = activeFull(), fullOn = R.full === true && Boolean(fullInfo?.user);
  const fullBar = fullOn ? `<div class="full-banner"><strong>โหมดเลขเต็ม (ผู้มีสิทธิ์: ${esc(fullInfo.user)})</strong> · แสดงจำนวนจริงทุกช่องโดยไม่ซ่อนกลุ่ม 1–4 และไม่ปัดเศษ · ยังไม่มีชื่อ, HN หรือ VN · ห้ามเผยแพร่หรือส่งต่อภาพหน้าจอ</div>` : "";
  const emptyBar = R.empty === true ? '<div class="msg warn"><strong>ช่วงนี้ไม่มีรายการลงทะเบียน (0 ครั้ง)</strong></div>' : "";
  $("view").innerHTML = `${fullBar}${emptyBar}<h2>${span}</h2>${R.countsHidden ? '<div class="msg warn"><strong>สัปดาห์นี้ยังไม่จบ</strong> จำนวนครั้งดูได้เป็นรายวัน ยอดรวมที่เขียนว่า "ราว" บวกจากยอดรายวันที่ปัดแล้ว ช่องที่ซ่อนจะแสดงหลังจันทร์ 06:00 น. เพื่อกันการเอายอดหลายวันมาลบกันแล้วรู้กลุ่มเล็ก</div>'
    : rough() ? `<p class="mut">ยอดช่วงนี้ปัดทีละ 5 ทั้งหน้า ผลรวมจึงอาจไม่ตรงกัน เวลารอไม่ได้ปัด${CUSTOM?.period?.kind === "week" && scope === "custom" ? ' ส่วนปุ่ม "สัปดาห์ล่าสุดที่จบแล้ว" แสดงยอดตรงของชุดที่เก็บไว้' : ""}</p>` : ""}
<div class="kpis">
<div class="kpi teal"><span>รับบริการทั้งหมด</span><b>${about(all)} ครั้ง</b><small>ทุกหน่วย</small></div>
<div class="kpi"><span>OPD ทั่วไป</span><b>${about(cl("10100").n)} ครั้ง</b><small>${share(cl("10100").n)}</small></div>
<div class="kpi"><span>ฉุกเฉิน ER</span><b>${about(cl("20100").n)} ครั้ง</b><small>${share(cl("20100").n)}</small></div>
<div class="kpi"><span>ครองเตียง</span><b>${R.ward ? p(used, beds, 999) : "—"}</b><small>${R.ward ? `${about(used)} จาก ${beds} เตียง (${bedRows.map(w => w[0]).join(" และ ")})` : "ดึงข้อมูลไม่ได้"}</small></div></div>
<div class="card"><div class="head"><h2>ผู้รับบริการมาเมื่อไร</h2><label>หน่วย <select id="clin">${R.clin.map(c => `<option value="${c.id}">${c.label} (${f(c.n)})</option>`).join("")}</select></label></div>
<p class="mut">นับตามเวลาลงทะเบียน หน่วยเป็นครั้ง</p><div id="when"></div></div>
<div class="card" id="origin" hidden></div>
<div class="card" id="scan"></div>
<div class="two">
${card("OPD: สร้างคิวถึงเริ่มเรียก", W, () => `<p class="mut">จากระบบคิว Q4U มีเวลาเริ่ม ${about(started)} จาก ${about(q)} คิว (${p(started, q)})</p>${stack(W.slice(0, 4), started < 0 ? q : started)}${leg([["c0", `ไม่ถึง 10 นาที ${f(W[0])}`], ["c1", `10-29 นาที ${f(W[1])}`], ["c2", `30-59 นาที ${f(W[2])}`], ["c3", `60 นาทีขึ้นไป ${f(W[3])}`]])}
<p style="margin-top:10px"><strong>อีก ${about(W[4])} คิวไม่มีเวลาเริ่ม</strong> ${isToday ? "อาจกำลังรอ หรือไม่ได้กดเริ่ม แยกไม่ได้" : "ผลนี้จึงยังไม่แทน OPD ทั้งหมด"}</p>`)}
${card("ER: ลงทะเบียนถึงบันทึกพยาบาลครั้งแรก", R.er, () => `<p class="mut">ภายใน 15 นาที ${p(R.er15[0], erN)} จาก ${about(erN)} ครั้ง</p>
${R.er.filter(x => x[0] !== "-" || x[1]).map(x => `<div class="row"><span>${x[0] === "-" ? "ไม่ระบุระดับ" : "ระดับ " + x[0]} <small>(${f(x[1])})</small></span>${stack(x.slice(2), x[1], ["c0", "c1", "c2", "c4"])}</div>`).join("")}
${leg([["c0", "0-5 นาที"], ["c1", "6-15 นาที"], ["c2", "เกิน 15 นาที"], ["c4", "ยังไม่มีเวลาที่ใช้ได้"]])}<p style="margin-top:10px"><strong>ยังไม่ใช่เวลารอคัดกรอง</strong> เพราะอาจดูแลผู้ป่วยก่อนแล้วค่อยบันทึก</p>`)}
${card("หลังรับบริการไปไหน", R.out, () => { const k = ["OPD", "ER", "OTHER"], n = ["OPD ทั่วไป", "ER", "หน่วยอื่น"];
  return table(["กลุ่ม", "กลับบ้าน", "นอน รพ.", "ส่งต่อ", "ยังไม่ระบุ", "อื่นๆ"], k.map((g, i) => [n[i], ...R.out[g].map(f)])); })}
${card("หอผู้ป่วย", R.ward, () => table(["หอ", "ผู้ป่วย", "เตียง", "ครองเตียง", "รับใหม่", "จำหน่าย"], R.ward.rows.map(w => [w[0], f(w[1]), w[2] || "รอยืนยัน", w[2] ? p(w[1], w[2], 999) : "—", f(w[3]), f(w[4])]))
  + `<p class="mut" style="margin-top:8px">${scope === "custom" && CUSTOM?.period?.kind === "week" && rough() ? "รับใหม่และจำหน่ายไม่แสดงในหน้ารายสัปดาห์แบบปกปิด · " : ""}ผู้ป่วยนับ${isToday ? "ตามข้อมูลล่าสุด" : `สิ้นวันที่ ${dFull(R.until)}`}${R.ward.none ? ` อีก ${f(R.ward.none)} รายไม่ระบุหอ ในนี้ค้างเกิน 30 วัน ${f(R.ward.noneOld)} ราย ไม่รวมในตาราง` : ""}${R.ward.other ? ` และอยู่หออื่น ${f(R.ward.other)} ราย` : ""}</p>`)}
${card("มาตรงกับวันนัด", R.appt, () => `<p class="mut">${about(ap)} จาก ${about(all)} ครั้ง${dayRough() ? " · รายวันปัดทีละ 5" : ""}</p><div${R.days.length > 10 ? ' style="max-height:360px;overflow-y:auto;padding-right:4px"' : ""}>${R.appt.map((x, i) => `<div class="row"><span>${dShort(R.days[i])} <small>(${f(x[1])}/${f(x[0])})</small></span>${stack(x.slice(1), x[0], ["c0", "c4"])}</div>`).join("")}</div><p class="mut">บอกได้แค่ว่ามาในวันนัด ไม่ใช่มาตรงเวลา และไม่ใช่อัตราผิดนัด</p>`)}
${card("บริการร่วม", true, () => table(["บริการ", "ครั้งที่มา", "รายการ", "ความคืบหน้าที่มีบันทึก"], [
  ["แล็บ", R.lab, x => `อนุมัติผล ${f(x.t)}`], ["เอกซเรย์ (ใบสั่ง)", R.xr, () => "—"], ["เอกซเรย์ (ถ่ายภาพ)", R.img, x => `มีเวลาถ่าย ${f(x.t)}`],
  ["ใบสั่งยา", R.rx, x => `พิมพ์ใบยา ${f(x.t)} ครั้ง`], ["ทันตกรรม", R.dent, x => `มีเวลา ${f(x.t)} ครั้ง`], ["ใบเสร็จ", R.cash, x => `มีเวลา ${f(x.t)}`]].map(([n, x, t]) => x ? [n, f(x.v), f(x.r), t(x)] : [n, "ดึงไม่ได้", "—", "—"])))}
</div>
<p class="mut">${fullOn ? "กำลังแสดงโหมดเลขเต็มสำหรับผู้มีสิทธิ์ (ระบบบันทึกประวัติการเข้าดู) · จอรวมและไฟล์รายงานที่ส่งออกยังคงซ่อนกลุ่มเล็กตามกติกาเดิม" : `เพื่อความเป็นส่วนตัว ช่องที่มี 1-4 ครั้งแสดงเป็น &lt;5 และบางช่องแสดงเป็น "ซ่อน" เพื่อให้คำนวณย้อนกลับได้ยาก${rough() || dayRough() ? ` · ${singleDay ? "ยอดวันนี้" : "ยอดรายวัน"}แสดง 0–4 เมื่อไม่มีเลยหรือมี 1-4 ครั้ง` : ""}`}</p>
<p class="mut">HiWin ไม่ได้บันทึกเวลารับยาจริง จึงมีเฉพาะครั้งที่สแกนจ่ายยา และยังไม่มีเวลารอแพทย์ของ ER (กว่าครึ่งไม่มีบันทึกแพทย์)</p>`;
  drawScan(true); drawOrigin(true);
  const hours = () => {
    const c = cl(clinic);
    const dayChart = singleDay ? "" : `<h3>รายวัน${dayRough() ? " (ปัดทีละ 5)" : ""}</h3>${R.days.length > 10 ? `<div class="scroll hours" tabindex="0" aria-label="กราฟรายวัน เลื่อนซ้ายขวาได้">${bars(c.day, R.days.map(dShort), true)}</div>` : bars(c.day, R.days.map(dShort))}`;
    $("when").innerHTML = dayChart + `<h3>รายชั่วโมง${singleDay ? "" : " รวมทั้งช่วง"}</h3>${c.hr.every(v => v === -2) ? '<p class="mut">ยังไม่แสดงจนกว่าสัปดาห์จะจบ</p>' : `<div class="scroll hours" tabindex="0" aria-label="กราฟรายชั่วโมง เลื่อนซ้ายขวาได้">${bars(c.hr, c.hr.map((_, h) => String(h).padStart(2, "0")), true)}</div>${c.hr.includes(-3) ? '<p class="mut">ชั่วโมงที่ไม่มีตัวเลขคือ 0–4 ครั้ง</p>' : ""}`}`;
  };
  $("clin").value = clinic; $("clin").onchange = e => { clinic = e.target.value; hours(); }; hours();
}

function banner() {
  const s = (scope === "custom" ? CUSTOM?.status : null) || D?.status, m = [], keep = s?.fetchedAt ? ` ตัวเลขที่เห็นดึงเมื่อ ${when(s.fetchedAt)}` : "";
  if (offline) m.push(["bad", `ติดต่อเครื่องกลาง NYFlow Insight ไม่ได้${keep}`]);
  else if (s) {
    const why = { writable: "หยุดดึงข้อมูล: บัญชีฐานข้อมูลนี้มีสิทธิ์เกินอ่านอย่างเดียว แจ้ง IT", login: "เข้าฐานข้อมูลไม่ได้: ชื่อผู้ใช้ รหัสผ่าน หรือสิทธิ์ไม่ถูกต้อง แจ้ง IT", key: "ฐานเป็น MySQL 8 ต้องใส่ DB_PUBLIC_KEY ก่อน แจ้ง IT", network: "ต่อฐานข้อมูลไม่ได้ ระบบจะลองใหม่เอง", other: "ดึงข้อมูลไม่สำเร็จ ระบบจะลองใหม่เอง" }[s.error];
    if (why) m.push(["bad", why + "." + keep]); else if (s.stopped) m.push(["bad", "การดึงข้อมูลหยุดนานผิดปกติ." + keep]);
    if (scope === "today" && D?.today && D.today.from !== s.now.slice(0, 10)) m.push(["bad", `ยังไม่มีข้อมูลของวันนี้ หน้าแรกเป็นข้อมูลวันที่ ${dFull(D.today.from)}`]);
    else if (scope !== "custom" && !s.error && s.stale) m.push(["warn", s.lag === -1 ? "ฐานสำรองหยุดรับข้อมูลจากฐานหลัก แจ้ง IT ตัวเลขอาจไม่ใช่ปัจจุบัน" : s.lag > 0 ? `ฐานสำรองตามหลังฐานหลัก ${Math.round(s.lag / 60)} นาที` : s.latest ? `ไม่มีรายการใหม่มา ${s.latestAge} นาที อาจไม่มีผู้ป่วย หรือฐานสำรองหยุดอัปเดต` : "ไม่พบรายการใหม่ตั้งแต่เมื่อวาน ฐานสำรองอาจหยุดอัปเดต"]);
    const R = activeReport(), lost = [...new Set((R?.missing || []).map(k => PART[k] || "ส่วนอื่น"))];
    if (R?.empty === true) m.push(["warn", "ช่วงนี้ไม่มีรายการลงทะเบียน (0 ครั้ง)"]);
    if (R?.balanced === false) m.push(["warn", "ยอดบางส่วนไม่ตรงกัน โปรดตรวจก่อนนำไปใช้"]);
    if (lost.length || R?.balanced === null) m.push(["warn", `ข้อมูลไม่ครบ${lost.length ? ` ดึงไม่ได้: ${lost.join(", ")}` : ""}${R?.balanced === null ? " จึงยังตรวจไม่ได้ว่ายอดกระทบกันครบ" : ""}`]);
  }
  const html = m.map(([c, t]) => `<div class="msg ${c}">${t}</div>`).join("");
  if ($("alert").innerHTML !== html) $("alert").innerHTML = html;
  $("meta").textContent = s?.fetchedAt ? `รายการล่าสุดในฐาน ${s.latest ? when(s.latest) : "ไม่พบ"} · ดึงเมื่อ ${s.fetchedAt.slice(11)} น.` : "รอข้อมูลรอบแรก";
}

async function loadCustom(query) {
  const q = query || window.nyflowPeriod?.query();
  if (!q) return;
  const reqId = ++customReq;
  const full = window.nyflowFull;
  window.nyflowPeriod?.setBusy(true, "กำลังดึงข้อมูล...");
  try {
    let url = full?.isActive() ? `/api/full/period/data?${q}` : `/api/period/data?${q}`;
    let r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(45000) });
    if (r.status === 401 && url.startsWith("/api/full/")) {
      full?.expire();
      url = `/api/period/data?${q}`;
      r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(45000) });
    }
    const body = await r.json().catch(() => ({}));
    if (reqId !== customReq) return;
    if (!r.ok) {
      window.nyflowPeriod?.setBusy(false, body.error || "ดึงข้อมูลช่วงที่เลือกไม่ได้", true);
      return;
    }
    CUSTOM = body;
    if (body.full) full?.syncSession(body.full); else full?.syncAvailable(body.fullAvailable);
    window.nyflowPeriod?.setBusy(false, body.fetchedAt ? `ดึงเมื่อ ${body.fetchedAt.slice(11)} น.` : "");
    if (scope === "custom") { draw(); banner(); }
  } catch {
    if (reqId === customReq) window.nyflowPeriod?.setBusy(false, "ติดต่อเซิร์ฟเวอร์ไม่ได้ ลองใหม่อีกครั้ง", true);
  }
}

async function load(force = false) {
  if (timer) { clearTimeout(timer); timer = null; }
  const full = window.nyflowFull;
  try {
    let url = full?.isActive() ? "/api/full/data" : "api/data";
    let r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15000) });
    if (r.status === 401 && url === "/api/full/data") {
      full?.expire();
      url = "api/data";
      r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(15000) });
    }
    if (!r.ok) throw 0;
    D = await r.json(); offline = false;
    if (D.full) full?.syncSession(D.full); else full?.syncAvailable(D.fullAvailable);
    const modeKey = D.full ? `full:${D.full.user}` : "public";
    if (scope !== "custom") {
      if (force || D.status.fetchedAt !== drawn || modeKey !== drawnMode || !$("scan")) { drawn = D.status.fetchedAt; drawnMode = modeKey; draw(); } else { drawScan(); drawOrigin(); }
    }
  } catch { offline = true; }
  banner();
  timer = setTimeout(() => load(false), D?.today ? 60000 : 10000);
}

function setScope(next) {
  scope = next;
  $("tToday")?.setAttribute("aria-pressed", String(next === "today"));
  $("tWeek")?.setAttribute("aria-pressed", String(next === "week"));
  $("tCustom")?.setAttribute("aria-pressed", String(next === "custom"));
  if (next === "custom") {
    window.nyflowPeriod?.show();
    if (!CUSTOM) loadCustom();
    else { draw(); banner(); }
  } else {
    window.nyflowPeriod?.hide();
    draw();
    banner();
  }
}
$("tToday").onclick = () => setScope("today");
$("tWeek").onclick = () => setScope("week");
if ($("tCustom")) $("tCustom").onclick = () => setScope("custom");
window.nyflowPeriod?.onSubmit(q => { if (scope !== "custom") setScope("custom"); loadCustom(q); });
window.nyflowFull?.onChange(() => { if (scope === "custom") loadCustom(); load(true); });
Promise.resolve(window.nyflowFull?.ready).finally(() => load(true));
})();
