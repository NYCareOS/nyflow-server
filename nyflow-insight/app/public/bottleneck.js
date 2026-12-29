// คอขวดตามเวลา: ตารางวัน × ช่วงเวลา แล้วแยกขั้นตอนของวันที่เลือก (อยู่ในหน้าผังการไหล) และบรรทัดสรุปในหน้า OPD/NCD
(() => {
  const DAYS = ["จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์"], SHORT = ["จ.", "อ.", "พ.", "พฤ.", "ศ."];
  const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  const STEPS = ["hx", "lab", "xr", "dr"], NAME = { hx: "ซักประวัติ", lab: "ผลแล็บ", xr: "เอกซเรย์", dr: "พบแพทย์" }, TINY = { hx: "ซักฯ", lab: "แล็บ", xr: "X-ray", dr: "แพทย์" };
  const CLINICS = ["10100", "c0100"], KEEP = 12, RETRY_MS = 2000, RETRIES = 3;
  const cache = new Map(), phone = window.matchMedia?.("(max-width: 760px)");
  let pt = "all", stat = "mid", quarter = false, sel = null, mounted = null;

  const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const dm = s => `${Number(s.slice(8, 10))} ${MO[Number(s.slice(5, 7)) - 1]}`, dmy = s => `${dm(s)} ${Number(s.slice(0, 4)) + 543}`;
  const num = n => (n === -3 ? "&lt;5" : String(n)), aria = n => (n === -3 ? "น้อยกว่า 5" : String(n));
  const level = n => (n < 5 ? 0 : n < 15 ? 1 : n < 30 ? 2 : n < 45 ? 3 : n < 60 ? 4 : 5);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  /** ดึงครั้งเดียวต่อช่วง (ช่วงที่จบแล้วไม่เปลี่ยน) คืน {data} | {error} | {busy} แล้วเรียก done เมื่อเสร็จ */
  function load(query, full, done) {
    const key = `${full ? "f" : "m"}:${query}`, hit = cache.get(key);
    if (hit) { if (hit.busy) hit.waiting.add(done); return hit; }
    const job = { busy: true, waiting: new Set([done]) };
    cache.set(key, job);
    while (cache.size > KEEP) cache.delete(cache.keys().next().value);
    (async () => {
      let out;
      try {
        for (let n = 0; ; n++) {
          const r = await fetch(`/api${full ? "/full" : ""}/period/bottleneck?${query}`, { cache: "no-store" }), body = await r.json().catch(() => ({}));
          if (r.ok) { out = { data: body }; break; }
          if (r.status === 401 && full) window.nyflowFull?.expire();
          if (r.status !== 503 || n >= RETRIES) { out = { error: body.error || "ดึงข้อมูลคอขวดไม่ได้" }; break; }
          await new Promise(ok => setTimeout(ok, RETRY_MS));
        }
      } catch { out = { error: "ติดต่อเซิร์ฟเวอร์ไม่ได้" }; }
      if (cache.get(key) === job) cache.set(key, out); // ถูกล้างไประหว่างรอ (เช่น ออกจากโหมดเลขเต็ม) ไม่เก็บกลับ
      job.waiting.forEach(fn => fn());
    })();
    return job;
  }
  // ออกจากโหมดเลขเต็มแล้วไม่เก็บเลขเต็มไว้ในหน้า
  window.nyflowFull?.onChange?.(() => { for (const k of cache.keys()) if (k.startsWith("f:")) cache.delete(k); });

  /** รวมช่องที่ติดขั้นตอนเดียวกันต่อเนื่อง */
  function runsOf(v) {
    const out = [];
    v.neck.forEach((k, i) => {
      const id = k && v.pre[i] ? "pre" : k, last = out.at(-1);
      if (last?.id === id) { last.b = i + 1; last.sum += k ? v.wait[k][i] : 0; } else out.push({ id, a: i, b: i + 1, sum: k ? v.wait[k][i] : 0 });
    });
    return out.filter(r => r.id);
  }

  /** ช่วงที่หนักสุดของทั้งช่วงข้อมูล ไม่นับที่รอก่อนเปิด */
  function worst(clinic) {
    let best = null;
    for (const d of clinic.days) for (const r of d.mid ? runsOf(d.mid) : []) if (r.id !== "pre" && (!best || r.sum > best.sum)) best = { ...r, d, peak: Math.max(...d.mid.wait[r.id].slice(r.a, r.b)) };
    return best;
  }

  const nameOfDay = d => `${DAYS[d.wd]}${d.date ? ` ${dm(d.date)}` : ""}`;
  const seg = (label, key, value, list) => `<div class="nk-pick"><span>${label}</span><div class="seg" role="group" aria-label="${label}">${list.map(([v, t]) => `<button type="button" data-nk="${key}" data-v="${v}" aria-pressed="${value === v}">${t}</button>`).join("")}</div></div>`;
  const blank = (title, text, button = "") => `<div class="card"><h2>${title}</h2><p class="mut">${text}</p>${button}</div>`;

  function show(el, ctx) {
    mounted = { el, ctx };
    const redraw = () => { if (mounted?.el === el && el.isConnected !== false) show(el, ctx); };
    const say = (...a) => { el.innerHTML = blank(...a); };
    if (!CLINICS.includes(ctx.clinic)) return say("คอขวดตามเวลา", "รอบแรกมีเฉพาะ OPD ทั่วไป และคลินิกพิเศษ NCD เลือกหน่วยด้านบนได้");
    if (ctx.noTime) return say("คอขวดตามเวลา", "ยังแสดงไม่ได้ เพราะบัญชีฐานข้อมูลยังอ่านเวลาซักประวัติและเวลาตรวจเสร็จไม่ได้");
    if (ctx.unfinished) {
      say("คอขวดตามเวลาดูได้เฉพาะช่วงที่จบแล้ว", "วันนี้หรือช่วงที่ยังไม่จบมีคนที่ยังตรวจไม่เสร็จ จำนวนคนรอจึงยังนับไม่ครบ", ctx.hasWeek ? '<button type="button" class="cmp-btn cmp-go" id="nkWeek">ดูสัปดาห์ล่าสุดที่จบแล้ว</button>' : "");
      el.querySelector("#nkWeek")?.addEventListener("click", ctx.openWeek);
      return;
    }
    const query = ctx.query + (ctx.kind === "month" && quarter ? "&months=3" : ""), got = load(query, ctx.full, redraw);
    const range = ctx.kind === "month" ? seg("ช่วงข้อมูล", "quarter", quarter ? "3" : "1", [["1", "เดือนเดียว"], ["3", "3 เดือนถึงเดือนนี้"]]) : "";
    if (!got.data) {
      el.innerHTML = `${range ? `<div class="nk-ctl">${range}</div>` : ""}${got.busy ? blank("คอขวดตามเวลา", "กำลังคำนวณจำนวนคนรอแต่ละช่วงเวลา...") : blank("ยังแสดงคอขวดไม่ได้", esc(got.error), '<button type="button" class="cmp-btn" id="nkRetry">ลองใหม่</button>')}`;
      el.querySelector("#nkRetry")?.addEventListener("click", () => { cache.delete(`${ctx.full ? "f" : "m"}:${query}`); show(el, ctx); });
      bind(el, ctx);
      return;
    }
    const B = got.data.bottleneck, C = B.ok ? B.clinics.find(c => c.id === ctx.clinic) : null;
    if (!C) return say("คอขวดตามเวลา", "ยังแสดงไม่ได้ เพราะบัญชีฐานข้อมูลยังอ่านเวลาของบางขั้นตอนไม่ได้");
    if (!C.days.some(d => d.mid)) {
      el.innerHTML = `${range ? `<div class="nk-ctl">${range}</div>` : ""}${blank("ช่วงนี้ไม่มีข้อมูลให้ดู", "ผังนี้ใช้เฉพาะวันจันทร์–ศุกร์ที่คลินิกมีคนมาอย่างน้อย 10 ครั้ง")}`;
      bind(el, ctx);
      return;
    }
    el.innerHTML = reportBar(ctx, query, redraw) + page(B, C, ctx, range);
    el.querySelector("#nkRepRetry")?.addEventListener("click", () => { cache.delete(`m:${query}`); show(el, ctx); });
    bind(el, ctx);
  }

  const usualOf = (many, mode) => (many ? (mode === "high" ? (quarter ? "วันที่แน่น (8 ใน 10 วันไม่เกินนี้)" : "วันที่แน่นสุดของเดือน") : "วันปกติ (ค่ากลางของวันเดียวกันทุกสัปดาห์)") : "ตัวเลขของแต่ละวันจริง");

  // --- รายงาน: ใช้ชุดปกปิดเสมอ โหมดเลขเต็มจึงต้องดึงชุดปกปิดมาก่อน ไม่มีชุดนั้นก็ไม่มีปุ่ม
  function reportBar(ctx, query, redraw) {
    const R = window.nyflowReport;
    if (!R?.info) return "";
    const got = load(query, false, redraw), B = got.data?.full ? null : got.data?.bottleneck, C = B?.ok ? B.clinics.find(c => c.id === ctx.clinic) : null;
    if (got.busy) return '<p class="mut">โหมดเลขเต็ม: กำลังเตรียมชุดปกปิดสำหรับออกรายงาน...</p>';
    if (!C?.days.some(d => d.mid)) return '<p class="mut">โหมดเลขเต็ม: ปิดการส่งออกไว้ชั่วคราวจนกว่าจะโหลดชุดปกปิดได้ <button type="button" class="cmp-btn" id="nkRepRetry">ลองใหม่</button></p>';
    const many = ctx.kind === "month", mode = many ? stat : "mid";
    return R.bar(() => report(B, C, got.data.fetchedAt, many, mode, usualOf(many, mode)), ["pdf", "csv", "png"], `รวมทุกขั้นตอน${many ? ` · PDF และรูปเป็นแบบ${mode === "high" ? "วันที่แน่น" : "วันปกติ"} ส่วน CSV มีทั้งสองแบบ` : ""}${ctx.full ? " · โหมดเลขเต็ม: ไฟล์ส่งออกยังเป็นแบบปกปิดเสมอ" : ""}`);
  }

  const FILL = ["#f1f4f5", "#fdeccb", "#f8c987", "#ee9a55", "#b8481f", "#8c1d18"], INK = ["#51656f", "#17354a", "#17354a", "#17354a", "#ffffff", "#ffffff"];
  /** ตารางสีเป็นรูปวาด cell(r, c) คืน { n, word, neck } หรือ null, tall = เวลาอยู่ด้านข้าง ตัวหนังสือจึงใหญ่พอบนกระดาษ A4 */
  function grid({ cols, rows, cell, tall, label }) {
    const L = tall ? 64 : 124, cw = tall ? Math.floor((900 - L) / cols.length) : 56, ch = tall ? 28 : 46, top = tall ? 46 : 26, W = L + cw * cols.length, H = top + ch * rows.length + 2;
    const t = (x, y, text, o = "") => `<text x="${x}" y="${y}" ${o}>${text}</text>`, two = (x, y, [a, b], o) => t(x, y, a, `${o} font-size="15" font-weight="700" fill="#17354a"`) + (b ? t(x, y + 17, b, `${o} font-size="13" fill="#496273"`) : "");
    const out = cols.map((c, i) => two(L + cw * (i + .5), 17, tall ? c : [c[0]], 'text-anchor="middle"'));
    rows.forEach((r, i) => {
      const y = top + ch * i;
      out.push(two(tall ? L - 10 : 0, y + (tall ? 19 : r[1] ? 19 : 28), r, tall ? 'text-anchor="end"' : ""));
      cols.forEach((_, j) => {
        const c = cell(i, j), x = L + cw * j, q = c ? level(c.n) : 0, mid = 'text-anchor="middle"', ink = `fill="${INK[q]}"`;
        out.push(`<rect x="${x + 1}" y="${y + 1}" width="${cw - 2}" height="${ch - 2}" fill="${c ? FILL[q] : "#ffffff"}" stroke="${c?.neck ? "#102e42" : "#ffffff"}" stroke-width="${c?.neck ? 2 : 0}"/>`);
        if (!c) out.push(t(x + cw / 2, y + ch / 2 + 5, "–", `${mid} font-size="15" fill="#51656f"`));
        else if (tall) out.push(t(x + cw / 2, y + 20, `<tspan font-weight="700">${num(c.n)}</tspan>${c.word ? `<tspan font-size="14"> ${c.word}</tspan>` : ""}`, `${mid} font-size="16" ${ink}`));
        else out.push(t(x + cw / 2, y + (c.word ? 20 : 28), num(c.n), `${mid} font-size="17" font-weight="700" ${ink}`), c.word ? t(x + cw / 2, y + 37, c.word, `${mid} font-size="12" ${ink}`) : "");
      });
    });
    return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">${out.join("")}</svg>`;
  }

  /** หนึ่งแถวต่อวัน × ช่วงเวลา × ตัวเลข น้อยกว่า 5 แยกสถานะไว้ ไม่ส่งรหัสภายในออกไป */
  function csvRows(B, C, many, low, T) {
    const out = [], val = n => (n < 5 ? ["", "น้อยกว่า 5 (รวม 0)"] : [n, "ประมาณ"]), D = "คนที่รออยู่โดยเฉลี่ยใน 30 นาทีนั้น";
    for (const d of C.days) {
      const at = { from: d.date || B.from, until: d.date || B.until, unit: C.label };
      if (!d.mid) { out.push({ ...at, part: DAYS[d.wd], filter: "ทุกแบบ", metric: "คนรอ: ทุกขั้นตอน", val: ["", "ไม่มีข้อมูล"], of: "คน", def: D, warn: "ไม่มีคนมาตรวจพอให้นับ (อาจเป็นวันหยุด)" }); continue; }
      for (const [v, filter] of many ? [[d.mid, usualOf(true, "mid")], [d.high, usualOf(true, "high")]] : [[d.mid, usualOf(false)]]) v.all.forEach((n, i) => {
        const add = (metric, x, of, def, warn) => out.push({ ...at, part: `${DAYS[d.wd]} ${T(i)}–${T(i + 1)}`, filter, metric, val: x, of, def, warn: [warn, low].filter(Boolean).join(" · ") });
        add("คนรอ: ทุกขั้นตอน", val(n), "คน", D, "ปัดทีละ 5 ผลรวมอาจไม่ตรงกัน");
        for (const k of STEPS) add(`คนรอ: ${NAME[k]}`, val(v.wait[k][i]), "คน", D, k === "dr" ? "รวมเวลาที่กำลังตรวจ" : "");
        add("คอขวด", v.neck[i] ? [NAME[v.neck[i]], v.pre[i] ? "ก่อนเปิด" : "คอขวด"] : ["", "ไม่มีขั้นตอนใดถึง 10 คน"], "ขั้นตอน", "ขั้นตอนที่คนค้างมากสุด ตั้งแต่ 10 คนขึ้นไป", "");
        if (v.arr) add("คนมาถึง", val(v.arr[i]), "คน", "จำนวนคนที่ลงทะเบียนใน 30 นาทีนั้น", "");
      });
    }
    return out;
  }

  function report(B, C, dataAt, many, mode, usual) {
    const V = d => d.mid && (mode === "high" ? d.high : d.mid), T = i => hhmm(B.start + i * B.slot), span = r => `${T(r.a)}–${T(r.b)}`, range = `${dmy(B.from)}${B.from === B.until ? "" : ` ถึง ${dmy(B.until)}`}`;
    const seen = C.days.filter(d => d.mid), slots = seen[0].mid.all.map((_, i) => i), about = n => (n < 5 ? "น้อยกว่า 5 คน" : `ราว ${n} คน`), sub = d => (d.date ? (d.mid ? dm(d.date) : "ไม่มีข้อมูล") : `${d.days} วัน`);
    const top = seen.reduce((b, d) => { V(d).all.forEach((n, i) => { if (!b || n > b.n) b = { d, i, n }; }); return b; }, null), v = V(top.d), neck = v.neck[top.i], pre = v.pre[top.i];
    const runs = seen.flatMap(d => runsOf(V(d)).filter(r => r.id !== "pre").map(r => ({ ...r, d }))), long = runs.reduce((b, r) => (!b || r.sum > b.sum ? r : b), null), quiet = top.n < 5;
    const word = (x, i) => (x.neck[i] ? (x.pre[i] ? "ก่อนเปิด" : TINY[x.neck[i]]) : ""), of = (d, i) => (V(d) ? { n: V(d).all[i], word: word(V(d), i) } : null), days = C.days.map(d => [DAYS[d.wd], sub(d)]), times = slots.map(i => [T(i)]);
    const map = grid({ tall: true, cols: days, rows: times, cell: (i, j) => of(C.days[j], i), label: "จำนวนคนรอแต่ละวันและเวลา" });
    const chart = grid({ cols: times, rows: days, cell: (i, j) => of(C.days[i], j), label: "จำนวนคนรอแต่ละวันและเวลา" });
    const share = k => (v.share[k] < 5 ? "&lt;5%" : `ราว ${v.share[k]}%`), steps = grid({ tall: true, cols: STEPS.map(k => [NAME[k], `${share(k)} ของเวลารอ`]), rows: times, label: "จำนวนคนรอแต่ละขั้นตอนของวันที่แน่นสุด",
      cell: (i, j) => { const mine = v.neck[i] === STEPS[j]; return { n: v.wait[STEPS[j]][i], word: mine ? (v.pre[i] ? "ก่อนเปิด" : "คอขวด") : "", neck: mine && !v.pre[i] }; } });
    const kpi = (k, x, s) => `<div><dt>${k}</dt><dd>${x}</dd><small>${s}</small></div>`, peak = d => { const n = Math.max(...V(d).all); return n < 5 ? "ไม่มีช่วงที่รอตั้งแต่ 5 คน" : `${T(V(d).all.indexOf(n))} น.<small>${about(n)}</small>`; };
    const claim = quiet ? "ไม่มีช่วงที่รอตั้งแต่ 5 คน" : `แน่นสุดวัน${nameOfDay(top.d)} ${T(top.i)}–${T(top.i + 1)} น. รอ${about(top.n)}`;
    const why = neck ? (pre ? `ส่วนใหญ่รอ${NAME[neck]} ซึ่งยังไม่เปิด` : `ติดที่${NAME[neck]}มากสุด ${about(v.wait[neck][top.i])}`) : "ไม่มีขั้นตอนใดค้างถึง 10 คน";
    const key = `<p class="rep-heat">คนรอ: ${["น้อยกว่า 5", "5–14", "15–29", "30–44", "45–59", "60 ขึ้นไป"].map((t, q) => `<span><i class="q${q}"></i>${t}</span>`).join("")}</p>`;
    const low = C.cov !== null && C.cov < 80 ? [`มีเวลาซักประวัติและตรวจเสร็จครบราว ${C.cov}% ของคนไข้ คนรอจริงอาจมากกว่าที่แสดง`] : [];
    return {
      file: `NYFlow-คอขวดตามเวลา-${C.id === "10100" ? "OPD" : "NCD"}${mode === "high" ? "-วันที่แน่น" : ""}-${B.from}${B.from === B.until ? "" : `_${B.until}`}`, title: `คอขวดตามเวลา ${C.label}`, range, filter: `ทุกขั้นตอน · ${usual}`, dataAt, partial: false, flags: [],
      body: `<section class="rep-sum"><h2>${claim}</h2><p>${why}</p></section>
        <dl class="rep-kpis">${kpi("ช่วงที่แน่นสุด", quiet ? "ไม่มี" : `${SHORT[top.d.wd]} ${T(top.i)}`, quiet ? "รอไม่ถึง 5 คนทุกช่วง" : `วัน${nameOfDay(top.d)} ถึง ${T(top.i + 1)} น.`)}
          ${kpi("คนรอในช่วงนั้น", about(top.n), "รวมทุกขั้นตอน โดยเฉลี่ย")}${kpi("ติดที่ไหน", neck ? NAME[neck] : "ไม่มี", neck ? `${about(v.wait[neck][top.i])}${pre ? " · ยังไม่เปิด" : ""}` : "ไม่มีขั้นตอนใดค้างถึง 10 คน")}
          ${kpi("คอขวดที่หนักสุด", long ? NAME[long.id] : "ไม่มี", long ? `วัน${nameOfDay(long.d)} ${span(long)} น.` : "ไม่มีขั้นตอนใดค้างถึง 10 คน")}</dl>
        <section class="rep-map"><h2>แต่ละวันแน่นช่วงไหน และติดที่ไหน</h2><p><small>${usual} · คำหลังตัวเลข = ขั้นตอนที่คนค้างมากสุด</small></p><div class="rep-chart">${map}</div>${key}</section>
        <section><h2>คอขวดรายวัน</h2><table class="rep-days"><thead><tr><th>วัน</th><th>แน่นสุด</th><th>ติดที่ไหน ช่วงใด</th><th>กินเวลารอมากสุดทั้งวัน</th></tr></thead><tbody>${C.days.map(d => {
          const name = `<th>${DAYS[d.wd]}<small>${d.date ? dm(d.date) : sub(d)}</small></th>`, x = V(d);
          if (!x) return `<tr>${name}<td colspan="3">ไม่มีคนมาตรวจพอให้นับ (อาจเป็นวันหยุด)</td></tr>`;
          return `<tr>${name}<td>${peak(d)}</td><td>${runsOf(x).map(r => `${span(r)} ${r.id === "pre" ? "รอก่อนเปิดบริการ" : `${NAME[r.id]} (สูงสุด${about(Math.max(...x.wait[r.id].slice(r.a, r.b)))})`}`).join("<br>") || "ไม่มีขั้นตอนใดค้างถึง 10 คน"}</td><td>${x.main.length ? `${x.main.map(k => NAME[k]).join(" และ")}<small>${x.share[x.main[0]] < 5 ? "&lt;5%" : `ราว ${x.share[x.main[0]]}%`}</small>` : "—"}</td></tr>`;
        }).join("")}</tbody></table></section>
        <section class="rep-map"><h2>แยกขั้นตอนของวันที่แน่นสุด: วัน${nameOfDay(top.d)}</h2><div class="rep-chart">${steps}</div>${key}</section>`,
      notes: [...low, "“พบแพทย์” รวมเวลาที่กำลังตรวจ เพราะ HiWin บันทึกเฉพาะเวลาตรวจเสร็จ", "ยังไม่มีรอรับยา เพราะ HiWin ไม่มีเวลารับยาจริง", "ยังไม่มีจำนวนเจ้าหน้าที่ จึงบอกได้ว่าคนค้างที่ไหน แต่บอกสาเหตุไม่ได้", "จำนวนคนปัดทีละ 5 ผลรวมจึงอาจไม่ตรงกัน", "นับเฉพาะจันทร์ถึงศุกร์ และเว้นวันที่แทบไม่มีคนมา เช่น วันหยุด"],
      defs: [["คนรอ", "คนที่รออยู่โดยเฉลี่ยใน 30 นาทีนั้น คนหนึ่งนับขั้นตอนเดียว ถ้ารอทั้งแล็บและเอกซเรย์ นับที่อย่างที่เสร็จช้ากว่า"], ["คอขวด", "ขั้นตอนที่คนค้างมากสุด ตั้งแต่ 10 คนขึ้นไป"], ["ก่อนเปิด", "ช่วงที่ยังไม่มีคนเสร็จจากขั้นตอนนั้นครบ 3 คน"], ...(many ? [mode === "high" ? ["วันที่แน่น", quarter ? "8 ใน 10 วันมีคนรอไม่เกินตัวเลขนี้" : "วันที่แน่นสุดของเดือน แยกตามวันจันทร์ถึงศุกร์"] : ["วันปกติ", "ค่ากลางของวันเดียวกันทุกสัปดาห์"]] : [])],
      chart, chartTitle: claim, chartNotes: [why, "คำใต้ตัวเลข = ขั้นตอนที่คนค้างมากสุด ตั้งแต่ 10 คนขึ้นไป · ตัวเลข = คนรอโดยเฉลี่ยใน 30 นาทีนั้น ปัดทีละ 5", "“พบแพทย์” รวมเวลาที่กำลังตรวจ · ยังไม่มีรอรับยา", ...low],
      rows: csvRows(B, C, many, low.join(" · "), T),
    };
  }

  function page(B, C, ctx, range) {
    const many = ctx.kind === "month", mode = many ? stat : "mid", V = d => d.mid && (mode === "high" ? d.high : d.mid), small = Boolean(phone?.matches);
    const T = i => hhmm(B.start + i * B.slot), N = C.days.find(d => d.mid).mid.all.length, slots = Array.from({ length: N }, (_, i) => i);
    const row = d => (V(d) ? (pt === "all" ? V(d).all : V(d).wait[pt]) : null);
    const top = C.days.reduce((b, d) => { row(d)?.forEach((n, i) => { if (!b || n > b.n) b = { d, i, n }; }); return b; }, null);
    const key = `${ctx.query}|${quarter}|${C.id}`;
    if (sel?.key !== key || !C.days.some(d => d.wd === sel.wd && d.mid)) sel = { key, wd: top.d.wd, i: top.i };
    const day = C.days.find(d => d.wd === sel.wd), v = V(day), about = ctx.full ? "" : "ราว ";
    const mark = (view, i) => (view.neck[i] ? (view.pre[i] ? "ก่อนเปิด" : TINY[view.neck[i]]) : "");
    const cell = (d, i) => {
      if (!V(d)) return `<span class="nk-na" aria-label="${DAYS[d.wd]} ไม่มีข้อมูล">–</span>`;
      const n = row(d)[i], m = pt === "all" ? mark(V(d), i) : "", on = d.wd === sel.wd && i === sel.i;
      return `<button type="button" class="nk-c q${level(n)}${on ? " on" : ""}" aria-pressed="${on}" data-wd="${d.wd}" data-i="${i}" aria-label="${DAYS[d.wd]} ${T(i)} รอ ${aria(n)} คน${m ? ` ${m === "ก่อนเปิด" ? m : `ติดที่${NAME[V(d).neck[i]]}`}` : ""}">${num(n)}${m ? `<small>${m}</small>` : ""}</button>`;
    };
    const dayNote = d => (d.date ? (d.mid ? dm(d.date) : "ไม่มีข้อมูล") : `${d.days} วัน${d.off ? ` (เว้น ${d.off})` : ""}`);
    const heads = `<span></span>${slots.map(i => `<span class="nk-h">${T(i)}</span>`).join("")}`;
    const map = small
      ? `<div class="nk-g" style="grid-template-columns:44px repeat(${C.days.length},1fr)"><span></span>${C.days.map(d => `<span class="nk-h"><b>${SHORT[d.wd]}</b><br>${d.date ? Number(d.date.slice(8)) : `${d.days} วัน`}</span>`).join("")}${slots.map(i => `<span class="nk-h nk-t">${T(i)}</span>${C.days.map(d => cell(d, i)).join("")}`).join("")}</div>`
      : `<div class="nk-g" style="grid-template-columns:104px repeat(${N},minmax(0,1fr))">${heads}${C.days.map(d => `<span class="nk-l">${DAYS[d.wd]}<small>${dayNote(d)}</small></span>${V(d) ? slots.map(i => cell(d, i)).join("") : `<span class="nk-na" style="grid-column:span ${N}">ไม่มีคนมาตรวจพอให้นับ (อาจเป็นวันหยุด)</span>`}`).join("")}</div>`;
    const stepCell = (k, i) => {
      const n = v.wait[k][i], m = v.neck[i] === k ? (v.pre[i] ? "ก่อนเปิด" : "คอขวด") : "", on = i === sel.i;
      return `<button type="button" class="nk-c q${level(n)}${on ? " on" : ""}${m === "คอขวด" ? " neck" : ""}" aria-pressed="${on}" data-wd="${day.wd}" data-i="${i}" aria-label="${NAME[k]} ${T(i)} รอ ${aria(n)} คน${m ? ` ${m}` : ""}">${num(n)}${m ? `<small>${m}</small>` : ""}</button>`;
    };
    const share = k => (v.share[k] < 5 ? "&lt;5%" : `${about}${v.share[k]}%`);
    const steps = small
      ? `<div class="nk-g" style="grid-template-columns:44px repeat(4,1fr)${v.arr ? " 52px" : ""}"><span></span>${STEPS.map(k => `<span class="nk-h"><b>${NAME[k]}</b><br>${share(k)}</span>`).join("")}${v.arr ? '<span class="nk-h">คนมาถึง</span>' : ""}${slots.map(i => `<span class="nk-h nk-t">${T(i)}</span>${STEPS.map(k => stepCell(k, i)).join("")}${v.arr ? `<span class="nk-a">${num(v.arr[i])}</span>` : ""}`).join("")}</div>`
      : `<div class="nk-g" style="grid-template-columns:104px repeat(${N},minmax(0,1fr))">${heads}${STEPS.map(k => `<span class="nk-l">${NAME[k]}<small>${share(k)} ของเวลารอ</small></span>${slots.map(i => stepCell(k, i)).join("")}`).join("")}${v.arr ? `<span class="nk-l">คนมาถึง<small>ต่อ 30 นาที</small></span>${v.arr.map(n => `<span class="nk-a">${num(n)}</span>`).join("")}` : ""}</div>`;
    const topNeck = pt === "all" ? V(top.d).neck[top.i] : null, runs = runsOf(v), dn = nameOfDay(day), i = sel.i, nk = v.neck[i];
    const usual = usualOf(many, mode);
    const moves = k => {
      const word = v.trend[k][i] > 0 ? "คิวกำลังยาวขึ้น" : v.trend[k][i] < 0 ? "คิวกำลังสั้นลง" : "คิวทรงตัว";
      return v.in ? `เข้า ${num(v.in[k][i])} · ออก ${num(v.out[k][i])}<br>${word}` : word;
    };
    return `
      <div class="nk-ctl">${range}${seg("รอที่", "pt", pt, [["all", "ทุกขั้นตอน"], ...STEPS.map(k => [k, NAME[k]])])}${many ? seg("ดูแบบ", "stat", stat, [["mid", "วันปกติ"], ["high", quarter ? "วันที่แน่น" : "วันที่แน่นสุด"]]) : ""}</div>
      <div class="card">
        <div class="head"><h2>${top.n < 5 ? `ไม่มีช่วงที่รอ${pt === "all" ? "" : NAME[pt]}ตั้งแต่ 5 คน` : `แน่นสุด วัน${nameOfDay(top.d)} ${T(top.i)}–${T(top.i + 1)} น. รอ${pt === "all" ? "" : NAME[pt]}${about || " "}${top.n} คน`}</h2><span class="pill plain">${C.label} · ${dmy(B.from)}${B.from === B.until ? "" : ` ถึง ${dmy(B.until)}`}</span></div>
        <p class="mut">${topNeck ? `${V(top.d).pre[top.i] ? `ส่วนใหญ่รอ${NAME[topNeck]} ซึ่งยังไม่เปิด` : `ติดที่${NAME[topNeck]}มากสุด ${about}${V(top.d).wait[topNeck][top.i]} คน`} · ` : ""}${usual} · กดช่องเพื่อดูแยกขั้นตอน</p>
        ${map}
        <div class="nk-leg"><b>คนรอ</b>${["น้อยกว่า 5", "5–14", "15–29", "30–44", "45–59", "60 ขึ้นไป"].map((t, q) => `<span><i class="q${q}"></i>${t}</span>`).join("")}${pt === "all" ? "<span>คำใต้ตัวเลข = ขั้นตอนที่คนค้างมากสุด</span>" : ""}</div>
      </div>
      <div class="card">
        <div class="head"><h2>${v.main.length ? `วัน${dn} ติดที่${v.main.map(k => NAME[k]).join(" และ")}มากสุด` : `วัน${dn} แทบไม่มีคนรอ`}</h2>${v.main.length ? `<span class="pill plain">${v.main.length > 1 ? "เท่ากัน ขั้นตอนละ " : ""}${about}${v.share[v.main[0]]}% ของเวลารอทั้งวัน</span>` : ""}</div>
        ${runs.length ? `<ul class="nk-runs">${runs.map(r => `<li><b>${T(r.a)}–${T(r.b)}</b> ${r.id === "pre" ? "รอก่อนเปิดบริการ" : `ติดที่${NAME[r.id]}`}</li>`).join("")}</ul>` : '<p class="mut">ไม่มีช่วงที่ขั้นตอนใดค้างถึง 10 คน</p>'}
        ${steps}
      </div>
      <div class="card nk-det" aria-live="polite">
        <div><small>ช่องที่เลือก</small><b>${dn}<br>${T(i)}–${T(i + 1)} น.</b></div>
        ${STEPS.map(k => `<div${nk === k ? ' class="neck"' : ""}><small>${NAME[k]}${nk === k ? (v.pre[i] ? " · ยังไม่เปิด" : " · คอขวด") : ""}</small><b>${num(v.wait[k][i])} คน</b><small>${moves(k)}</small></div>`).join("")}
      </div>
      ${C.cov !== null && C.cov < 80 ? `<div class="msg warn">มีเวลาซักประวัติและตรวจเสร็จครบ${about || " "}${C.cov}% ของคนไข้ คนรอจริงอาจมากกว่าที่แสดง</div>` : ""}
      <details class="nk-how"><summary>นับอย่างไร</summary><ul>
        <li>ตัวเลข = คนที่รออยู่โดยเฉลี่ยในช่วง 30 นาทีนั้น คนหนึ่งนับขั้นตอนเดียว ถ้ารอทั้งแล็บและเอกซเรย์ นับที่อย่างที่เสร็จช้ากว่า</li>
        <li>คอขวด = ขั้นตอนที่คนค้างมากสุด ตั้งแต่ 10 คนขึ้นไป · ก่อนเปิด = ช่วงที่ยังไม่มีคนเสร็จจากขั้นตอนนั้นครบ 3 คน</li>
        <li>“พบแพทย์” รวมเวลาที่กำลังตรวจ เพราะ HiWin บันทึกเฉพาะเวลาตรวจเสร็จ</li>
        <li>ยังไม่มีรอรับยา เพราะ HiWin ไม่มีเวลารับยาจริง และยังไม่มีจำนวนเจ้าหน้าที่ ต้องใช้ตารางเวร</li>
        <li>${ctx.full ? "โหมดเลขเต็ม แสดงจำนวนจริงปัดเป็นคน" : "จำนวนคนปัดทีละ 5 ผลรวมจึงอาจไม่ตรงกัน"}${v.arr ? "" : " · จำนวนคนมาถึงแสดงเมื่อเลือกดูรายเดือนหรือ 3 เดือน"}</li>
        <li>นับเฉพาะคนที่มีเวลาครบถึงขั้นตอนนั้น${C.cov === null ? "" : ` (ครบทั้งซักประวัติและตรวจเสร็จ ${about}${C.cov}%)`}</li>
      </ul></details>`;
  }

  function bind(el, ctx) {
    const again = (selector) => { show(el, ctx); el.querySelector(selector)?.focus({ preventScroll: true }); };
    el.querySelectorAll("button[data-nk]").forEach(b => b.addEventListener("click", () => {
      const { nk, v } = b.dataset;
      if (nk === "pt") pt = v; else if (nk === "stat") stat = v; else quarter = v === "3";
      again(`[data-nk="${nk}"][data-v="${v}"]`);
    }));
    el.querySelectorAll(".card").forEach((card, at) => {
      const cells = [...card.querySelectorAll("button.nk-c")];
      cells.forEach((b, n) => b.addEventListener("click", () => {
        sel = { ...sel, wd: Number(b.dataset.wd), i: Number(b.dataset.i) };
        show(el, ctx);
        el.querySelectorAll(".card")[at]?.querySelectorAll("button.nk-c")[n]?.focus({ preventScroll: true });
      }));
    });
  }

  /** บรรทัดเดียวในหน้า OPD/NCD กดแล้วไปผังเต็ม */
  function line(el, ctx) {
    const put = (text, go) => {
      el.innerHTML = `<div class="nk-line"><span><b>คอขวดตามเวลา</b> ${text}</span>${go ? `<button type="button" class="cmp-btn">${go}</button>` : ""}</div>`;
      el.querySelector("button")?.addEventListener("click", () => ctx.open(ctx.clinic));
    };
    if (ctx.unfinished) { if (ctx.hasWeek) put("ดูได้เมื่อจบช่วงแล้ว", "ดูช่วงที่จบแล้ว"); return; }
    const got = load(ctx.query, ctx.full, () => { if (el.isConnected !== false) line(el, ctx); });
    if (got.busy) return put("กำลังคำนวณ...");
    const C = got.data?.bottleneck?.ok ? got.data.bottleneck.clinics.find(c => c.id === ctx.clinic) : null;
    if (!C) return put("ยังดึงข้อมูลไม่ได้", "เปิดผัง");
    const w = worst(C), B = got.data.bottleneck, T = i => hhmm(B.start + i * B.slot);
    put(w ? `${nameOfDay(w.d)} ${T(w.a)}–${T(w.b)} น. ติดที่${NAME[w.id]} สูงสุด${ctx.full ? " " : "ราว "}${w.peak} คน` : C.days.some(d => d.mid) ? "ไม่มีช่วงที่ขั้นตอนใดค้างถึง 10 คน" : "ช่วงนี้ไม่มีวันทำการให้นับ", "ดูผังเต็ม");
  }

  phone?.addEventListener?.("change", () => { if (mounted?.el.isConnected) show(mounted.el, mounted.ctx); });
  window.nyflowNeck = { show, line };
})();
