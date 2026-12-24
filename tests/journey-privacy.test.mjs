// กลุ่ม 1-4 ครั้งต้องย้อนหาไม่ได้จากตัวเลขอื่นในหน้า Journey และหน้า /details (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import { aggregateJourney, rowToMetrics, secureJourney, JOURNEY_WORDS } from "../nyflow-insight/app/journey.mjs";
import { Suppressor, shareOut } from "../nyflow-insight/app/suppress.mjs";
import { addDays, assertAggregate, buildReport, wordsFor } from "../nyflow-insight/app/report.mjs";

const TODAY = "2026-12-23", CAPS = { hasTimeCols: true, hasLabDates: true, hasXrReq: true };
const UNITS = ["10100", "20100", "z0200", "40100", "c0100", "z0300", "x0100", "u0100", "a0100", "q9999"]; // q9999 = หน่วยนอกรายชื่อ
const range = n => Array.from({ length: n }, (_, i) => i), sum = a => a.reduce((x, y) => x + y, 0);
const small = v => v > 0 && v < 5;

function rng(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pad = x => String(x).padStart(2, "0"), hm = m => Math.floor(m / 60) * 100 + (m % 60), clock = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

function visits(seed, n, days = 1) {
  const r = rng(seed), ra = rng(seed + 9e6), rd = rng(seed + 7e6); // สุ่มนัดและบันทึกแพทย์แยกชุด
  // สองช่องนี้มีเฉพาะ ER ในคิวรีจริง ที่นี่ใส่ทุกหน่วยเพื่อพิสูจน์ว่าหน่วยอื่นไม่ส่งออก
  const stampRow = dr_rows => ({ dr_rows, dr_same: dr_rows && +(rd() < 0.7), nr_same: +(rd() < [0.8, 0.5, 0.04][seed % 3]) });
  return range(n).map(() => {
    const u = r(), cln = u < 0.4 ? "10100" : u < 0.65 ? "c0100" : u < 0.85 ? "20100" : UNITS[Math.floor(r() * 10)];
    const m = Math.min(1380, Math.floor(cln === "20100" ? r() * 1380 : 390 + Math.abs(r() + r() - 0.7) * 400));
    const d = addDays(TODAY, -Math.floor(r() * days)), hx = m + 5 + Math.floor(r() * 30), dr = hx + 10 + Math.floor(r() * r() * 160);
    const lab = r() < 0.4, xr = r() < 0.15, ok = x => x < 1439 && r() < 0.95;
    return {
      vstdttm: `${d} ${clock(m)}`, cln, is_appt: +(ra() < (cln === "c0100" ? 0.8 : [0.05, 0.35, 0.6, 0.95][seed % 4])), ...stampRow(+(rd() < [0.03, 0.45, 0.9][seed % 3])), ovstost: r() < 0.8 ? 1 : [0, 3, 4, 2][Math.floor(r() * 4)],
      nrxtime: ok(hx) ? hm(hx) : null, drxtime: ok(dr) ? hm(dr) : null, has_lab: +lab, has_xr: +xr,
      lab_srvtime: lab && ok(hx) ? hm(hx) : null, lab_approvetime: lab && ok(dr) ? String(hm(r() < 0.4 ? hx + 2 : dr)) : null,
      xr_rqttime: xr ? hm(hx) : null, xr_xrytime: xr && ok(dr) ? hm(dr) : null,
      rx_prtdttm: r() < 0.7 ? `${d} ${clock(Math.min(dr, 1439))}` : null,
    };
  });
}

/** ผลหน้า /details ของข้อมูลชุดเดียวกัน ผ่าน buildReport ตัวจริง */
function details(rows, days) {
  const group = f => {
    const m = new Map();
    rows.forEach(x => { const k = JSON.stringify(f(x)); m.set(k, (m.get(k) || 0) + 1); });
    return [...m].map(([k, n]) => ({ ...JSON.parse(k), n }));
  };
  const has = k => rows.filter(x => x[k]).length;
  const q = async sql => {
    if (/DATE_FORMAT\(o.vstdttm,'%Y-%m-%d'\) d, HOUR/.test(sql)) return group(x => ({ d: x.vstdttm.slice(0, 10), h: Number(x.vstdttm.slice(11, 13)), c: x.cln }));
    if (/THEN 'OPD'/.test(sql)) return group(x => ({ g: x.cln === "10100" ? "OPD" : x.cln === "20100" ? "ER" : "OTHER", s: x.ovstost }));
    if (/FROM oapp/.test(sql)) return group(x => ({ d: x.vstdttm.slice(0, 10) })).map(x => ({ ...x, a: rows.filter(y => y.is_appt && y.vstdttm.startsWith(x.d)).length }));
    if (/JOIN lbbk/.test(sql)) return [{ v: has("has_lab"), r: has("has_lab"), t: has("has_lab") }];
    if (/JOIN xryrqt/.test(sql)) return [{ v: has("has_xr"), r: has("has_xr") }];
    if (/JOIN prsc/.test(sql)) return [{ v: rows.length, r: rows.length, t: has("rx_prtdttm") }];
    return /COUNT\(DISTINCT/.test(sql) ? [{ v: 0, r: 0, t: 0 }] : [];
  };
  return buildReport(q, addDays(TODAY, 1 - days), addDays(TODAY, 1), []);
}

const journey = (rows, report) => aggregateJourney(rows, { from: TODAY, until: TODAY, capabilities: CAPS, report });

// ---- คนดูที่พยายามย้อนหา: เขียนแยกจากโค้ดจริง เห็นเฉพาะ JSON ที่ส่งออก ----
const BANDS = { before08: h => h < 8, "08_10": h => h >= 8 && h < 10, "10_12": h => h >= 10 && h < 12, after12: h => h >= 12 };
const ROUTES = ["no_dx", "lab_only", "xr_only", "lab_xr"], TYPES = ["walkin", "appt"], OUT = ["home", "admit", "refer", "open", "other"];

/** ช่วงที่เป็นไปได้ของแต่ละยอดจากรหัสที่แสดง แล้วบีบช่วงด้วยยอดรวมจนไม่ขยับ */
function attack(res, rep) {
  const R = new Map(), lines = [], masked = [];
  const put = (k, code) => { R.set(k, code === undefined || code === -2 ? [0, 1e6] : code === -1 ? [1, 4] : [code, code]); if (code === -1) masked.push(k); return k; };
  const units = res.clinics.filter(c => c.id !== "all");
  put("all.n", res.clinics.find(c => c.id === "all").n);
  for (const c of units) {
    const k = x => `${c.id}.${x}`, add = (t, parts) => lines.push([t, parts]);
    put(k("n"), c.n); c.heatmap.forEach(x => put(k(`h${x.h}`), x.n));
    OUT.forEach(o => put(k(o), c.flow.outcomes[o]));
    ROUTES.forEach(r => { put(k(r), c.flow.routes[r]); put(k(`rx.${r}`), c.flow.rxByRoute[r]); put(k(`no.${r}`)); add(k(r), [k(`rx.${r}`), k(`no.${r}`)]); });
    c.bands.forEach(b => { put(k(b.id), b.n); add(k(b.id), range(24).filter(BANDS[b.id]).map(h => k(`h${h}`))); });
    if (c.drRecord) { put(k("doc.yes"), c.drRecord.yes); put(k("doc.no"), c.drRecord.no); add(k("n"), [k("doc.yes"), k("doc.no")]); }
    if (c.stamp) for (const g of ["yes", "no"]) { const st = Object.keys(c.stamp[g]); st.forEach(x => put(k(`st.${g}.${x}`), c.stamp[g][x])); add(k(`doc.${g}`), st.map(x => k(`st.${g}.${x}`))); }
    put(k("rx"), c.flow.rxTotal); put(k("lab"), c.lab.total); put(k("xr"), c.xr.total);
    add(k("n"), range(24).map(h => k(`h${h}`))); add(k("n"), OUT.map(k)); add(k("n"), ROUTES.map(k)); add(k("n"), c.bands.map(b => k(b.id)));
    add(k("rx"), ROUTES.map(r => k(`rx.${r}`))); add(k("lab"), [k("lab_only"), k("lab_xr")]); add(k("xr"), [k("xr_only"), k("lab_xr")]);
    // เปอร์เซ็นต์ที่ปัดเศษบอกช่วงของจำนวนได้
    for (const [whole, s, key] of [["n", c.overall.drCov, "dr"], ["n", c.overall.hxCov, "hx"], ["lab", c.lab.cov, "lok"], ["xr", c.xr.cov, "xok"]]) {
      put(k(key)); put(k(`${key}.no`)); add(k(whole), [k(key), k(`${key}.no`)]);
      const n = R.get(k(whole)); if (n[0] !== n[1] || s.pct === null) continue;
      const fit = range(n[0] + 1).filter(y => { const p = (100 * y) / n[0]; return s.bound === 1 ? p >= s.pct : s.bound === -1 ? p <= s.pct : Math.abs(p - s.pct) <= (s.bound === 2 ? 5 : 1); });
      R.set(k(key), [Math.min(...fit), Math.max(...fit)]);
      if (s.bound === 0 && s.pct > 0 && s.pct < 100) masked.push(k(`${key}.no`));
    }
    if (c.stamp) add(k("dr.no"), [k("st.yes.noTime"), k("st.no.noTime")]);
  }
  const { parts } = units.find(c => c.id === "other");
  for (const x of parts) put(`other.${x.id}.n`, x.n);
  lines.push(["other.n", parts.map(x => `other.${x.id}.n`)]);
  const { split } = units.find(c => c.id === "10100");
  if (split) {
    const k = x => `10100.${x}`;
    for (const t of TYPES) put(k(`${t}.n`), split[t].n);
    lines.push([k("n"), TYPES.map(t => k(`${t}.n`))]);
    // /details บอกยอดนัดทั้ง รพ.: ส่วนที่ไม่ใช่ OPD ก็เป็นกลุ่มที่ลบหาได้
    if (rep) {
      put("rest", undefined); put("rest.appt", undefined); put("rest.walkin", undefined); put("d.appt", rep.total.appt);
      lines.push(["all.n", [k("n"), "rest"]], ["rest", ["rest.appt", "rest.walkin"]], ["d.appt", [k("appt.n"), "rest.appt"]]);
      rep.appt.forEach(([n, a, w], i) => { put(`day${i}`, n); put(`day${i}.a`, a); put(`day${i}.w`, w); lines.push([`day${i}`, [`day${i}.a`, `day${i}.w`]]); });
      lines.push(["d.appt", rep.appt.map((_, i) => `day${i}.a`)], ["all.n", rep.appt.map((_, i) => `day${i}`)]);
    }
  }
  lines.push(["all.n", units.map(c => `${c.id}.n`)]);
  for (let moved = true; moved;) {
    moved = false;
    const cut = (k, lo, hi) => { const r = R.get(k); if (lo > r[0]) { r[0] = lo; moved = true; } if (hi < r[1]) { r[1] = hi; moved = true; } };
    for (const [t, parts] of lines) {
      const lo = sum(parts.map(k => R.get(k)[0])), hi = sum(parts.map(k => R.get(k)[1])), [tl, th] = R.get(t);
      cut(t, lo, hi);
      for (const k of parts) { const [a, b] = R.get(k); cut(k, tl - (hi - b), th - (lo - a)); }
    }
  }
  return masked.filter(k => { const [a, b] = R.get(k); return a === b && small(a); });
}

/** โลกอื่น: จำนวนชุดใหม่ต้องบวกลงตัวและตรงกับทุกตัวเลขที่ส่งออก ตรวจจาก JSON ไม่ใช้ระดับการซ่อนภายใน */
function assertFits(res, at, note) {
  const fits = (key, code) => {
    const v = at(key);
    assert.ok(Number.isInteger(v) && v >= 0, `${note}: ${key} ติดลบ`);
    if (code === -1) assert.ok(small(v), `${note}: ${key}=${v} แต่แสดง <5`);
    else if (code !== -2) assert.equal(v, code, `${note}: ${key}`);
  };
  const ratio = (s, yes, no) => {
    const y = at(yes), n = y + at(no), p = (100 * y) / n;
    if (s.hid) return;
    if (s.pct === null) return assert.equal(n, 0, `${note}: ${yes}`);
    assert.ok(s.bound === 1 ? p >= s.pct : s.bound === -1 ? p <= s.pct : Math.abs(p - s.pct) <= (s.bound === 2 ? 5 : s.pct === 99 || s.pct === 1 ? 1 : 0.5) + 1e-9, `${note}: ${yes} ${y}/${n} ไม่ตรง ${JSON.stringify(s)}`);
  };
  const timed = (st, key) => assert.equal(st.med !== null, at(key) >= 5, `${note}: ${key} กับค่ากลาง`);
  fits("all.n", res.clinics[0].n);
  assert.equal(at("all.n"), sum(res.clinics.slice(1).map(c => at(`${c.id}.n`))));
  for (const c of res.clinics.slice(1)) {
    const k = x => `${c.id}.${x}`, add = (t, parts) => assert.equal(at(k(t)), sum(parts.map(x => at(k(x)))), `${note}: ยอดรวม ${k(t)}`);
    fits(k("n"), c.n); c.heatmap.forEach(x => fits(k(`hr.${x.h}`), x.n));
    OUT.forEach(o => fits(k(`out.${o}`), c.flow.outcomes[o]));
    ROUTES.forEach(r => { fits(k(`rt.${r}`), c.flow.routes[r]); fits(k(`rx.${r}`), c.flow.rxByRoute[r]); assert.ok(at(k(`rx.${r}`)) <= at(k(`rt.${r}`))); });
    assert.equal(c.drRecord !== null, c.id === "20100", `${note}: แยกบันทึกแพทย์เฉพาะ ER`);
    if (c.drRecord) { fits(k("doc.yes"), c.drRecord.yes); fits(k("doc.no"), c.drRecord.no); add("n", ["doc.yes", "doc.no"]); }
    assert.equal(c.stamp !== null, c.id === "20100", `${note}: ผลเช็กเวลาตรวจเสร็จเฉพาะ ER`);
    if (c.stamp) {
      for (const g of ["yes", "no"]) { const st = Object.keys(c.stamp[g]); st.forEach(x => fits(k(`st.${g}.${x}`), c.stamp[g][x])); add(`doc.${g}`, st.map(x => `st.${g}.${x}`)); }
      add("dr.no", ["st.yes.noTime", "st.no.noTime"]);
    }
    fits(k("rx"), c.flow.rxTotal); fits(k("lab"), c.lab.total); fits(k("xr"), c.xr.total); fits(k("over"), c.overall.rx120.over);
    add("n", range(24).map(h => `hr.${h}`)); add("n", OUT.map(o => `out.${o}`)); add("n", ROUTES.map(r => `rt.${r}`)); add("rx", ROUTES.map(r => `rx.${r}`));
    add("lab", ["rt.lab_only", "rt.lab_xr"]); add("xr", ["rt.xr_only", "rt.lab_xr"]);
    add("n", ["hx.yes", "hx.no"]); add("n", ["dr.yes", "dr.no"]); add("rx", ["rxt", "norxt"]); add("rxt", ["pass", "over"]);
    add("lab", ["labOk.yes", "labOk.no"]); add("labOk.yes", ["lab04", "lab5"]); add("xr", ["xrOk.yes", "xrOk.no"]);
    ratio(c.overall.hxCov, k("hx.yes"), k("hx.no")); ratio(c.overall.drCov, k("dr.yes"), k("dr.no")); ratio(c.overall.rx120, k("pass"), k("over"));
    ratio(c.lab.cov, k("labOk.yes"), k("labOk.no")); ratio(c.lab.zeroToFour, k("lab04"), k("lab5")); ratio(c.xr.cov, k("xrOk.yes"), k("xrOk.no"));
    timed(c.overall.regToHx, k("hx.yes")); timed(c.overall.regToDr, k("dr.yes")); timed(c.overall.regToRx, k("rxt")); timed(c.lab.geFive, k("lab5")); timed(c.xr.stats, k("xrOk.yes"));
    for (const b of c.bands) {
      fits(k(`${b.id}.n`), b.n); add(`${b.id}.n`, range(24).filter(BANDS[b.id]).map(h => `hr.${h}`));
      add(`${b.id}.rxt`, [`${b.id}.pass`, `${b.id}.over`]); ratio(b.rx120, k(`${b.id}.pass`), k(`${b.id}.over`)); timed(b.regToRx, k(`${b.id}.rxt`));
      assert.ok(at(k(`${b.id}.rxt`)) <= at(k(`${b.id}.n`)));
    }
    for (const x of ["pass", "over", "rxt"]) add(x, Object.keys(BANDS).map(b => `${b}.${x}`));
    // มุมมองย่อย: OPD แยกตามนัด และหน่วยอื่นแยกคลินิก
    const parts = c.split ? TYPES.map(t => [k(t), c.split[t]]) : c.parts ? c.parts.map(x => [`d.${x.id === "unnamed" ? "other" : x.id}`, x]) : [], big = parts.filter(([, s]) => !s.few);
    for (const [name, s] of parts) if (c.parts) { fits(`${name}.n`, s.n); assert.equal(at(`${name}.n`) < 10, s.few, `${note}: ${name} กับเกณฑ์ 10 ครั้ง`); }
    if (parts.length) assert.equal(at(k("n")), sum(parts.map(([name]) => at(`${name}.n`))));
    for (const [name, s] of big) {
      const T = x => `${name}.${x}`;
      fits(T("n"), s.n); assert.equal(at(T("rxt")), at(T("pass")) + at(T("over")), `${note}: ${name}`); ratio(s.rx120, T("pass"), T("over"));
      for (const [st, key] of [[s.regToHx, "hx.yes"], [s.regToDr, "dr.yes"], [s.regToRx, "rxt"], [s.lab, "lab5"], [s.xr, "xrOk.yes"]]) { timed(st, T(key)); assert.ok(at(T(key)) <= at(T("n"))); }
    }
    if (big.length) for (const x of ["pass", "over", "rxt", "hx.yes", "dr.yes", "lab5", "xrOk.yes"]) assert.equal(at(k(x)), sum(big.map(([name]) => at(`${name}.${x}`))) + (c.parts ? at(`d.few.${x}`) : 0), `${note}: ${k(x)}`);
  }
}

test("shareOut: whole numbers, honest bounds, and a 1-4 side never has a unique answer", () => {
  assert.deepEqual(shareOut(0, 0), { pct: null, bound: 0, hid: false });
  assert.deepEqual(shareOut(2, 2), { pct: null, bound: 0, hid: true });
  assert.deepEqual(shareOut(60, 0), { pct: 100, bound: 0, hid: false });
  assert.deepEqual(shareOut(0, 6), { pct: 0, bound: 0, hid: false });
  assert.deepEqual(shareOut(59, 1), { pct: 93, bound: 1, hid: false });
  assert.deepEqual(shareOut(2, 38), { pct: 10, bound: -1, hid: false });
  assert.deepEqual(shareOut(5, 1), { pct: null, bound: 0, hid: true });
  assert.deepEqual(shareOut(10, 5), { pct: 67, bound: 0, hid: false });
  assert.equal(shareOut(1995, 5).pct, 99); // ไม่ปัดเป็น 100% ทั้งที่มีคนเกิน
  assert.equal(shareOut(5, 1995).pct, 1);
  assert.deepEqual(shareOut(67, 33, 1), { pct: 65, bound: 2, hid: false });
  assert.deepEqual(shareOut(67, 33, 2), { pct: null, bound: 0, hid: true });
  for (let n = 5; n <= 300; n++) for (const level of [0, 1]) {
    const seen = new Map();
    for (let no = 0; no <= n; no++) {
      const out = shareOut(n - no, no, level), p = (100 * (n - no)) / n;
      assertAggregate(out, new Set());
      if (out.pct !== null) assert.ok(out.bound === 1 ? p >= out.pct : out.bound === -1 ? p <= out.pct : Math.abs(p - out.pct) <= (out.bound === 2 ? 5 : 1), `n=${n} no=${no}`);
      const k = JSON.stringify(out);
      seen.set(k, [...(seen.get(k) || []), no]);
    }
    for (const nos of seen.values()) if (nos.some(o => small(o) || small(n - o))) assert.ok(nos.length >= 4, `n=${n} เดาได้: ${nos}`);
  }
});

test("หน้าเว็บบอกว่าคลินิกถึง 10 ครั้งหรือไม่ จำนวนอื่นที่ใช้พิสูจน์ต้องไม่ข้ามเกณฑ์นั้น", () => {
  const S = new Suppressor();
  S.cell("big", 11, { pri: 1, min: 10 }); S.cell("few", 8, { pri: 1, below: 10 });
  const at = (k, x) => S.levelFor(S.cells.get(k), x);
  assert.deepEqual([at("big", 9), at("few", 10)], [Infinity, Infinity]);
  assert.ok(at("big", 10) < Infinity && at("few", 9) < Infinity);
});

test("a lone hidden hour can no longer be found by subtracting from the total", async () => {
  const at = (h, n) => range(n).map(() => ({ vstdttm: `${TODAY} ${pad(h)}:00`, cln: "10100", ovstost: 1, nrxtime: h * 100 + 10, drxtime: h * 100 + 30, has_lab: 0, has_xr: 0 }));
  const opd = (await journey([...at(8, 12), ...at(9, 15), ...at(13, 3)])).clinics.find(c => c.id === "10100");
  assert.equal(opd.heatmap[13].n, -1);
  assert.ok([opd.n, opd.heatmap[8].n, opd.heatmap[9].n].includes(-2)); // เดิม 30 - 12 - 15 = 3
  assert.ok([opd.n, opd.bands[0].n, opd.bands[1].n, opd.bands[2].n].includes(-2));
});

const SIZES = [[12, 1, 12], [30, 1, 12], [80, 1, 10], [200, 1, 6], [560, 7, 6]];

for (const [n, days, runs] of SIZES) test(`Journey alone, ${n} visits / ${days} day(s): every 1-4 group has another possible answer`, async () => {
  let groups = 0, open = 0;
  for (let s = 0; s < runs; s++) {
    const rows = visits(1000 + s * 7 + n, n, days), res = await journey(rows), S = await secureJourney(rows.map(rowToMetrics));
    assertAggregate(res, new Set([...wordsFor([]), ...JOURNEY_WORDS]));
    const note = `n=${n} seed=${s}`;
    assertFits(res, k => S.cells.get(k).v, `${note} จำนวนจริง`);
    assert.deepEqual(attack(res), [], note);
    for (const c of S.list) {
      groups++;
      if (!c.proof) { open++; continue; }
      const other = k => { const x = S.cells.get(k); return x.v + (c.proof.d.get(x) || 0); };
      assert.ok(small(other(c.key)) && other(c.key) !== c.v);
      assertFits(res, other, `${note} ${c.key}`);
    }
  }
  assert.ok(groups > 100 && open <= groups / 500, `พิสูจน์ไม่ได้ ${open}/${groups}`);
});

test("without the joint guard the same attack does find 1-4 groups", async t => {
  t.mock.method(Suppressor.prototype, "secure", async function () { this.list = []; return this; });
  let found = 0;
  for (let s = 0; s < 5; s++) found += attack(await journey(visits(1080 + s * 7, 80))).length;
  assert.ok(found > 20, `พบ ${found}`);
});

for (const [n, days] of [[30, 1], [80, 1], [200, 1], [560, 7]]) test(`Journey next to /details, ${n} visits / ${days} day(s): same hidden cells and nothing new to subtract`, async () => {
  let groups = 0, extra = 0;
  for (let s = 0; s < 3; s++) {
    const rows = visits(3000 + s * 7 + n, n, days), rep = await details(rows, days), res = await journey(rows, rep);
    assertAggregate(res, new Set([...wordsFor([]), ...JOURNEY_WORDS]));
    for (const id of ["all", "10100", "20100", "c0100", "z0200"]) {
      const c = res.clinics.find(x => x.id === id), d = rep.clin.find(x => x.id === id);
      assert.equal(c.n, d.n);
      if (id !== "all") assert.deepEqual(c.heatmap.map(x => x.n), d.hr);
    }
    for (const [id, g] of [["10100", "OPD"], ["20100", "ER"]]) assert.deepEqual(OUT.map(o => res.clinics.find(x => x.id === id).flow.outcomes[o]), rep.out[g]);
    // รายคลินิกใน 'other' ต้องแสดงยอดเดียวกับหน้า /details
    for (const x of res.clinics.find(c => c.id === "other").parts) assert.equal(x.n, rep.clin.find(d => d.id === (x.id === "unnamed" ? "other" : x.id)).n, x.id);
    // 'other' ของ Journey รวม 6 หน่วย ห้ามหยิบเลขของ 'other' ใน /details ที่มีเฉพาะหน่วยนอกรายชื่อ
    const real = rows.filter(x => !["10100", "20100", "c0100", "z0200"].includes(x.cln)).length, shown = res.clinics.find(x => x.id === "other").n;
    assert.ok(shown === -2 || shown === (small(real) ? -1 : real), `other ${shown} จริง ${real}`);

    const S = await secureJourney(rows.map(rowToMetrics), rep);
    const split = res.clinics.find(x => x.id === "10100").split;
    assert.ok(split);
    assert.deepEqual(attack(res, rep).filter(k => /\.(walkin|appt)\.n$/.test(k)), []);
    groups += S.list.length;
    for (const c of S.list.filter(c => c.proof)) for (const [cell, d] of c.proof.d) if (cell.known !== undefined && cell.known !== null) {
      const v = cell.v + d; // โลกอื่นต้องตรงกับหน้า /details ด้วย
      assert.ok(cell.known === -1 ? small(v) : cell.known === -2 ? v >= 0 : v === cell.known, `${c.key} ขัดกับ /details ที่ ${cell.key}`);
    }
    // กลุ่มที่ยังย้อนหาได้ต้องมาจาก /details เอง: ซ่อนทุกยอดของ Journey แล้วก็ยังหาคำตอบอื่นไม่ได้
    const left = S.list.filter(c => !c.proof);
    for (const i of S.items) i.level = i.max;
    for (const c of left) if ([1, 2, 3, 4].some(x => x !== c.v && S.witness(c, x, Infinity, 5000))) extra++;
  }
  assert.ok(groups > 50 && extra === 0, `Journey ทำให้ย้อนหาได้เพิ่ม ${extra}/${groups}`);
});

test("hiding work gives the server time to answer other requests", async () => {
  const rows = visits(1, 200), rep = await details(rows, 1);
  let last = performance.now(), gap = 0;
  const tick = setInterval(() => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; }, 5);
  await journey(rows, rep);
  clearInterval(tick);
  assert.ok(gap < 2000, `ค้าง ${Math.round(gap)} ms`);
});

test("OPD แยก walk-in กับมาตามนัด: สองฝั่งรวมกันได้ทั้งหมด และกลุ่มเล็กลบหาไม่ได้", async () => {
  const at = (n, is_appt, late = 0) => range(n).map(i => ({ vstdttm: `${TODAY} 08:00`, cln: "10100", ovstost: 1, is_appt, nrxtime: 810, drxtime: is_appt ? 830 : 900, has_lab: 0, has_xr: 0, rx_prtdttm: `${TODAY} ${i < late ? "10:30" : "09:00"}` }));
  const opd = async (rows, rep) => (await journey(rows, rep)).clinics.find(c => c.id === "10100");
  const both = await opd([...at(20, 0, 8), ...at(12, 1, 6)]);
  assert.deepEqual([both.n, both.split.walkin.n, both.split.appt.n], [32, 20, 12]);
  assert.deepEqual([both.split.walkin.hxToDr.med, both.split.appt.hxToDr.med], [50, 20]);
  assert.deepEqual([both.split.walkin.rx120.pct, both.split.appt.rx120.pct], [60, 50]);
  // 32 - 29 = 3 ต้องหาไม่ได้
  const few = await opd([...at(29, 0), ...at(3, 1)]);
  assert.equal(few.split.appt.n, -1);
  assert.ok([few.n, few.split.walkin.n].includes(-2));
  assert.equal(few.split.appt.hxToDr.med, null);
  // หน่วยอื่นไม่แยก และเมื่ออ่านข้อมูลนัดไม่ได้ต้องไม่เดาว่าเป็น walk-in ทั้งหมด
  assert.equal((await journey(at(20, 0))).clinics.find(c => c.id === "c0100").split, null);
  assert.equal((await opd(at(20, undefined))).split, null);
  // ไม่มีใครมีนัดเลย: แสดงเลขศูนย์ได้
  assert.equal((await opd(at(20, 0))).split.appt.n, 0);
});

test("ยอดนัดในหน้า /details ลบกับ OPD แล้วต้องไม่บอกกลุ่มนัดเล็กของหน่วยอื่น", async () => {
  const at = (n, cln, is_appt) => range(n).map(() => ({ vstdttm: `${TODAY} 08:00`, cln, ovstost: 1, is_appt, nrxtime: 810, drxtime: 830, has_lab: 0, has_xr: 0, rx_prtdttm: `${TODAY} 09:00` }));
  const rows = [...at(30, "10100", 0), ...at(20, "10100", 1), ...at(3, "c0100", 1), ...at(25, "c0100", 0)];
  const rep = await details(rows, 1), { split } = (await journey(rows, rep)).clinics.find(c => c.id === "10100");
  assert.equal(rep.total.appt, 23);
  assert.equal(split.appt.n, -2); // 23 - 20 = 3 คนของ NCD
});
