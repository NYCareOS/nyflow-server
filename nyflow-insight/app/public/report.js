// ออกรายงานจากตัวเลขที่ server ซ่อนกลุ่มเล็กแล้วเท่านั้น หน้านี้ไม่คำนวณใหม่และไม่ขอข้อมูลเพิ่ม
// ปุ่มขึ้นเมื่อ server ส่งข้อมูล report มาด้วยเท่านั้น (ไม่ส่ง = ปิด)
(() => {
const FONT = '"Sarabun","Thonburi","Leelawadee UI","Noto Sans Thai",Tahoma,sans-serif';
const HOSPITAL = "โรงพยาบาลน้ำยืน", SAMPLE = "ข้อมูลสมมติ ห้ามใช้ตัดสินใจ";
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const plain = h => String(h).replace(/<br\s*\/?>|<\/(p|div|li)>/g, " ").replace(/<[^>]*>/g, "").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const day = s => `${Number(s.slice(8, 10))} ${MO[Number(s.slice(5, 7)) - 1]} ${Number(s.slice(0, 4)) + 543}`;
const at = s => `${day(s)} ${s.slice(11, 16)} น.`;
const nowThai = () => new Date(Date.now() + 7 * 36e5).toISOString().slice(0, 16).replace("T", " ");

let info = null, make = null;

// --- ค่าหนึ่งช่อง: แยก 0, <5, 0–4, ซ่อน และไม่มีข้อมูล ออกจากกันเสมอ
const VAL = {
  count: n => n == null ? ["", "ไม่มีข้อมูล"] : n === -3 ? ["", "0–4"] : n === -1 ? ["", "<5"] : n < 0 ? ["", "ซ่อน"] : [n, "ตัวเลข"],
  /** n = จำนวนคนที่มีสิทธิ์มีเวลานั้น ใช้แยก "ไม่มีใครเลย" กับ "มีแต่ไม่ถึง 5" */
  time: (v, n) => v == null ? ["", n === 0 ? "ไม่มีข้อมูล" : "มีเวลาไม่ถึง 5 ครั้ง"] : [v, "ตัวเลข"],
  share: x => x?.hid ? ["", "ซ่อน"] : x?.pct == null ? ["", "ไม่มีข้อมูล"] : [x.pct, { 1: "อย่างน้อย", "-1": "ไม่เกิน", 2: "ประมาณ" }[x.bound] || "ตัวเลข"],
  about: n => [n, "ประมาณ"],
};

// --- CSV: หนึ่งแถวต่อหนึ่งตัวเลข เปิดใน Excel แล้วทำ Pivot ได้ทันที
const HEAD = ["รายงาน", "ตั้งแต่", "ถึง", "ช่วง", "จุดบริการ", "ตัวกรอง", "ตัวชี้วัด", "ค่า", "หน่วยนับ", "สถานะ", "นิยาม", "ข้อควรระวัง", "ข้อมูลล่าสุดเมื่อ", "ออกรายงานเมื่อ", "รุ่นระบบ", "ชนิดข้อมูล"];
/** ตัวเลขส่งเป็นตัวเลข ข้อความที่ Excel อาจอ่านเป็นสูตรให้นำหน้าด้วย ' */
const cell = v => typeof v === "number" ? String(v) : `"${(/^[\s\u0000-\u001f]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(v) ? "'" : "") + String(v ?? "").replace(/\r?\n/g, " ").replace(/"/g, '""')}"`;
const csv = d => "\ufeff" + [HEAD, ...d.rows.map(r => [d.title, r.from, r.until, r.part || "", r.unit, r.filter || "ทั้งหมด", r.metric, r.val[0], r.of, r.val[1], r.def, r.warn || "", d.dataAt, d.madeAt, d.version, d.sample ? SAMPLE : "ข้อมูลจริง"])].map(x => x.map(cell).join(",")).join("\r\n") + "\r\n";

// --- PDF: เอกสารแยกจากหน้าจอ พิมพ์ผ่านเบราว์เซอร์
const flagsOf = d => [...(d.sample ? [SAMPLE] : []), ...(d.flags || [])];
function paper(d) {
  const meta = [["ช่วงข้อมูล", d.range], ["หน่วยและตัวกรอง", d.filter], ["ข้อมูลล่าสุด", d.dataTxt || at(d.dataAt)], ["ออกรายงาน", at(d.madeAt)], ["ระบบ", `NYFlow Insight ${d.version}`]];
  return `<header class="rep-head"><div><small>${HOSPITAL} · NYFlow Insight</small><h1>${esc(d.title)}</h1></div><p class="rep-range">${esc(d.range)}</p></header>
    ${flagsOf(d).map(t => `<p class="rep-flag">${esc(t)}</p>`).join("")}
    <dl class="rep-meta">${meta.slice(1).map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
    ${d.body}
    <div class="rep-notes"><section><h2>ข้อควรระวัง</h2><ul>${d.notes.map(t => `<li>${esc(t)}</li>`).join("")}</ul></section>
    <section><h2>คำที่ใช้</h2><ul>${d.defs.map(([k, v]) => `<li><strong>${esc(k)}</strong> ${esc(v)}</li>`).join("")}</ul></section></div>`;
}
const cssText = s => `"${String(s).replace(/["\\\n<]/g, " ")}"`;
function pdf(d) {
  document.getElementById("report")?.remove();
  document.getElementById("reportPage")?.remove();
  const el = document.createElement("article"), page = document.createElement("style");
  el.id = "report"; el.innerHTML = paper(d);
  page.id = "reportPage";
  const left = [d.sample ? "ข้อมูลสมมติ" : "", d.partial ? "ข้อมูลยังไม่ครบวัน" : "", d.title, d.range].filter(Boolean).join(" · ");
  page.textContent = `@page{size:A4 portrait;margin:12mm 12mm 16mm;@top-left{content:" "}@top-center{content:" "}@top-right{content:" "}@bottom-left{content:${cssText(left)};font:9pt ${FONT};color:#496273}@bottom-right{content:"หน้า " counter(page) " / " counter(pages);font:9pt ${FONT};color:#496273}}`;
  document.body.append(el, page);
  document.body.classList.add("reporting");
  const was = document.title;
  document.title = d.file; // ชื่อไฟล์ที่เบราว์เซอร์เสนอตอนบันทึก PDF
  const done = () => { document.title = was; document.body.classList.remove("reporting"); el.remove(); page.remove(); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  window.print();
}

// --- PNG: วาดจากกราฟโดยตรง ใช้ data: ซึ่งกติกาความปลอดภัยของเว็บอนุญาตอยู่แล้ว
const KEEP = ["fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-linecap", "opacity", "font-size", "font-weight"];
/** ฝังสีและขนาดจากหน้าเว็บลงในกราฟ เพราะรูปที่แยกออกไปไม่เห็น app.css */
function flat(html) {
  const box = document.createElement("div");
  box.style.cssText = "position:absolute;left:-9999px;top:0";
  box.innerHTML = html;
  document.body.append(box);
  const svg = box.querySelector("svg");
  for (const e of svg.querySelectorAll("*")) { const s = getComputedStyle(e); for (const k of KEEP) e.setAttribute(k, s.getPropertyValue(k)); }
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  svg.setAttribute("font-family", FONT);
  const out = { src: new XMLSerializer().serializeToString(svg), w: Number(svg.getAttribute("width")), h: Number(svg.getAttribute("height")) };
  box.remove();
  return out;
}
/** ตัดบรรทัดไทยตามคำ */
function wrap(ctx, text, width) {
  const words = [...new Intl.Segmenter("th", { granularity: "word" }).segment(text)].map(x => x.segment), out = [""];
  for (const w of words) if (out.at(-1) && ctx.measureText(out.at(-1) + w).width > width) out.push(w.trimStart()); else out[out.length - 1] += w;
  return out;
}
async function png(d) {
  const { src, w, h } = flat(d.chart), P = 32, W = w + 2 * P, K = 2, img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(src);
  await img.decode();
  const cv = document.createElement("canvas"), ctx = cv.getContext("2d");
  const LINES = [["700 24px", "#102e42", `${d.title}: ${d.chartTitle}`], ["600 17px", "#102e42", `${d.range} · ${d.filter}`], ...flagsOf(d).map(t => ["700 17px", "#9f1f17", t]), null,
    ...d.chartNotes.map(t => ["400 14px", "#17354a", t]), ["400 14px", "#496273", `${HOSPITAL} · ข้อมูลล่าสุด ${d.dataTxt || at(d.dataAt)} · ออกรายงาน ${at(d.madeAt)} · NYFlow Insight ${d.version}`]];
  const lay = LINES.map(l => { if (!l) return null; ctx.font = `${l[0]} ${FONT}`; const lh = Math.round(Number(l[0].match(/(\d+)px/)[1]) * 1.5); return { font: ctx.font, col: l[1], lh, lines: wrap(ctx, l[2], w) }; });
  const H = 2 * P + h + 20 + lay.reduce((n, l) => n + (l ? l.lh * l.lines.length : 0), 0);
  cv.width = W * K; cv.height = H * K;
  ctx.scale(K, K);
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
  let y = P;
  for (const l of lay) {
    if (!l) { ctx.drawImage(img, P, y + 10, w, h); y += h + 20; continue; }
    ctx.font = l.font; ctx.fillStyle = l.col; ctx.textBaseline = "middle";
    for (const t of l.lines) { ctx.fillText(t, P, y + l.lh / 2); y += l.lh; }
  }
  return new Promise((ok, no) => cv.toBlob(b => b ? ok(b) : no(new Error("PNG")), "image/png"));
}

function save(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/** ปิดท้ายเอกสาร: รุ่น เวลาออก และป้ายข้อมูลสมมติ มาจากที่เดียวทุกชนิดไฟล์ */
const finish = d => ({ ...d, madeAt: nowThai(), version: info.version, sample: info.sample === true });
async function run(kind) {
  const d = finish(make());
  if (d.partial && kind !== "pdf") throw new Error("ข้อมูลยังไม่ครบวัน ออกได้เฉพาะ PDF");
  if (kind === "pdf") pdf(d);
  if (kind === "csv") save(new Blob([csv(d)], { type: "text/csv;charset=utf-8" }), `${d.file}.csv`);
  if (kind === "png") save(await png(d), `${d.file}.png`);
}
const NAME = { pdf: "PDF", csv: "CSV (Excel)", png: "รูปกราฟ PNG" };
function bar(fn, kinds, note) {
  if (!info) return "";
  make = fn;
  return `<div class="rep-bar" role="group" aria-label="ออกรายงาน"><strong>ออกรายงาน</strong>${kinds.map(k => `<button type="button" class="cmp-btn" data-rep="${k}">${NAME[k]}</button>`).join("")}<span class="mut" id="repNote" role="status">${note}</span></div>`;
}
document.addEventListener?.("click", e => {
  const b = e.target.closest?.("button[data-rep]");
  if (b) run(b.dataset.rep).catch(() => { const n = document.getElementById("repNote"); if (n) n.textContent = "ออกรายงานไม่สำเร็จ ลองใหม่อีกครั้ง"; });
});

window.nyflowReport = { bar, plain, esc, day, at, VAL, HEAD, csv, paper, finish, png, set info(x) { info = x?.version ? x : null; }, get info() { return info; } };
})();
