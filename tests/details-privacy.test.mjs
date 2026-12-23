// กลุ่ม 1-4 ครั้งในหน้า /details ต้องย้อนหาไม่ได้จากเลขอื่นในหน้าเดียวกันหรืออีกแท็บ (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import { Suppressor } from "../nyflow-insight/app/suppress.mjs";
import { addDays, assertAggregate, buildReport, wordsFor } from "../nyflow-insight/app/report.mjs";

const TODAY = "2026-12-23", UNITS = ["10100", "20100", "z0200", "40100", "c0100", "z0300", "x0100", "u0100", "a0100", "q9999"]; // q9999 = หน่วยนอกรายชื่อ
const WARDS = [{ code: "02", label: "Ward1", beds: 40 }, { code: "03", label: "Ward2", beds: 40 }, { code: "01", label: "LR", beds: null }];
const range = n => Array.from({ length: n }, (_, i) => i), sum = a => a.reduce((x, y) => x + y, 0), small = v => v > 0 && v < 5;

function rng(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** โรงพยาบาลสมมติ: 7 วันก่อนกับวันนี้ใช้ผู้ป่วยในชุดเดียวกัน เพราะสองแท็บดูต่อกันได้ */
function hospital(seed, perDay) {
  const r = rng(seed), pick = a => a[Math.floor(r() * a.length)];
  const visits = range(8 * perDay).map(() => {
    const u = r(), c = u < 0.4 ? "10100" : u < 0.65 ? "c0100" : u < 0.85 ? "20100" : pick(UNITS), lab = r() < 0.4, xr = r() < 0.15, rx = r() < 0.8;
    return { d: addDays(TODAY, -Math.floor(r() * 8)), h: c === "20100" ? Math.floor(r() * 24) : Math.min(23, 6 + Math.floor(Math.abs(r() + r() - 0.7) * 8)), c,
      s: r() < 0.8 ? 1 : pick([0, 3, 4, 2]), a: +(r() < 0.3), lv: r() < 0.1 ? "-" : pick(["1", "2", "3", "3", "4", "4", "5"]), b: Math.floor(r() * r() * 4),
      lab: lab ? 1 + Math.floor(r() * 3) : 0, labT: r() < 0.9, xr: +xr, xrT: r() < 0.9, rx: rx ? 1 + Math.floor(r() * 5) : 0, rxT: r() < 0.95, cash: +(r() < 0.5), dtT: r() < 0.8 };
  });
  const queue = visits.filter(x => x.c === "10100" && r() < 0.9).map(x => ({ d: x.d, b: Math.floor(r() * 5) }));
  const stays = range(30 + Math.floor(perDay / 4)).map(() => { const from = -Math.floor(r() * 14); return { w: r() < 0.05 ? null : pick(["02", "02", "03", "03", "01", "09"]), from, to: r() < 0.6 ? from + Math.floor(r() * 8) : null }; });
  return { visits, queue, stays };
}

/** ตอบคิวรีจริงของ buildReport จากข้อมูลสมมติ */
function answer({ visits, queue, stays }) {
  const group = (rows, f) => { const m = new Map(); rows.forEach(x => { const k = JSON.stringify(f(x)); m.set(k, (m.get(k) || 0) + 1); }); return [...m].map(([k, n]) => ({ ...JSON.parse(k), n })); };
  return async (sql, args) => {
    const from = args[0], to = args[1], V = visits.filter(x => x.d >= from && x.d < to), day = n => addDays(TODAY, n), n = (k, f = () => true) => V.filter(x => x[k] && f(x)).length;
    if (/HOUR\(/.test(sql)) return group(V, x => ({ d: x.d, h: x.h, c: x.c }));
    if (/THEN 'OPD'/.test(sql)) return group(V, x => ({ g: x.c === "10100" ? "OPD" : x.c === "20100" ? "ER" : "OTHER", s: x.s }));
    if (/q4u_queue/.test(sql)) return group(queue.filter(x => x.d >= from && x.d < to), x => ({ b: x.b }));
    if (/optriage/.test(sql)) return group(V.filter(x => x.c === "20100"), x => ({ lv: x.lv, b: x.b }));
    if (/oapp/.test(sql)) return [...new Set(V.map(x => x.d))].map(d => ({ d, a: V.filter(x => x.d === d && x.a).length, n: V.filter(x => x.d === d).length }));
    if (/DATEDIFF/.test(sql)) return group(stays.filter(x => day(x.from) < from && (x.to === null || day(x.to) >= from)), x => ({ w: x.w })).map(x => ({ ...x, old: x.w ? 0 : Math.floor(x.n / 2) }));
    if (/i\.rgtdate>=\?/.test(sql)) return group(stays.filter(x => day(x.from) >= from && day(x.from) < to), x => ({ w: x.w }));
    if (/i\.dchdate>=\?/.test(sql)) return group(stays.filter(x => x.to !== null && day(x.to) >= from && day(x.to) < to), x => ({ w: x.w }));
    if (/JOIN lbbk/.test(sql)) return [{ v: n("lab"), r: sum(V.map(x => x.lab)), t: sum(V.map(x => (x.labT ? x.lab : 0))) }];
    if (/JOIN xryrqt/.test(sql)) return [{ v: n("xr"), r: n("xr") }];
    if (/JOIN xryrgt/.test(sql)) return [{ v: n("xr"), r: n("xr"), t: n("xr", x => x.xrT) }];
    if (/JOIN prsc /.test(sql)) return [{ v: n("rx"), r: sum(V.map(x => x.rx)), t: n("rx", x => x.rxT) }];
    if (/JOIN rcpt/.test(sql)) return [{ v: n("cash"), r: n("cash"), t: n("cash") }];
    const T = V.filter(x => x.c === "40100");
    assert.match(sql, /dtdx/);
    return [{ v: T.length, r: T.length, t: T.filter(x => x.dtT).length }];
  };
}

/** สองแท็บของหน้า /details พร้อมตัวซ่อนที่ใช้จริง (ดักไว้เพื่อตรวจคำตอบอื่นที่มันอ้าง) */
async function pages(t, data, guard = true) {
  const engines = [], secure = Suppressor.prototype.secure;
  const spy = t.mock.method(Suppressor.prototype, "secure", async function () { engines.push(this); if (!guard) { this.list = []; return this; } return secure.call(this); });
  const q = answer(data), report = (from, to, before) => buildReport(q, from, to, WARDS, (k, e) => { throw e; }, before);
  const week = await report(addDays(TODAY, -7), TODAY), today = await report(TODAY, addDays(TODAY, 1), week);
  spy.mock.restore();
  return { tabs: { t: today, w: week }, engines: { t: engines[1], w: engines[0] } };
}

// ---- คนดู: เขียนแยกจากโค้ดจริง เห็นเฉพาะ JSON ที่ส่งออก รู้ว่ายอดใดบวกกันได้ ----
function view(p) {
  const cells = {}, lines = [], units = p.clin.slice(1).map(c => c.id), K = (n, name) => range(n).map(i => `${name}.${i}`);
  const list = (name, codes) => { codes.forEach((c, i) => { cells[`${name}.${i}`] = c; }); return K(codes.length, name); };
  for (const c of p.clin) { cells[`${c.id}.n`] = c.n; lines.push([`${c.id}.n`, list(`${c.id}.hr`, c.hr)], [`${c.id}.n`, list(`${c.id}.day`, c.day)]); }
  for (const k of ["n", ...K(24, "hr"), ...K(p.days.length, "day")]) lines.push([`all.${k}`, units.map(u => `${u}.${k}`)]);
  cells["wait.n"] = p.total.wait; lines.push(["wait.n", list("wait", p.wait)]);
  lines.push(["10100.n", list("out.OPD", p.out.OPD)], ["20100.n", list("out.ER", p.out.ER)], ["out.OTHER.n", list("out.OTHER", p.out.OTHER)], ["out.OTHER.n", units.slice(2).map(u => `${u}.n`)]);
  p.er.forEach(([, n, ...a], i) => { cells[`er.${i}.n`] = n; lines.push([`er.${i}.n`, list(`er.${i}`, a)]); });
  lines.push(["20100.n", K(5, "er").map(k => `${k}.n`)], ["20100.n", list("er15", p.er15)]);
  for (const s of [0, 1]) lines.push([`er15.${s}`, range(5).flatMap(i => [`er.${i}.${2 * s}`, `er.${i}.${2 * s + 1}`])]);
  p.appt.forEach(([, ...a], i) => lines.push([`all.day.${i}`, list(`appt.${i}`, a)]));
  cells["appt.n"] = p.total.appt; lines.push(["appt.n", range(p.appt.length).map(i => `appt.${i}.0`)]);
  p.ward.rows.forEach(([, n, , a, d], i) => { Object.assign(cells, { [`w.${i}.n`]: n, [`w.${i}.a`]: a, [`w.${i}.d`]: d }); lines.push([`w.${i}.t`, [`w.${i}.s`, `w.${i}.a`]], [`w.${i}.t`, [`w.${i}.n`, `w.${i}.d`]]); });
  cells["w.used"] = p.ward.used; lines.push(["w.used", ["w.0.n", "w.1.n"]]);
  Object.assign(cells, { "w.none": p.ward.none, "w.noneOld": p.ward.noneOld, "w.other": p.ward.other }); lines.push(["w.none", ["w.noneOld", "w.none-w.noneOld"]]);
  for (const k of ["lab", "xr", "img", "rx", "cash", "dent"]) for (const x of "vrt") cells[`${k}.${x}`] = p[k][x];
  for (const [a, b] of [["lab.r", "lab.t"], ["img.r", "img.t"], ["rx.v", "rx.t"], ["cash.r", "cash.t"], ["dent.v", "dent.t"]]) lines.push([a, [b, `${a}-${b}`]]);
  lines.push(["40100.n", ["dent.v"]]);
  return { cells, lines };
}
const matches = (code, v) => (code === undefined ? v >= 0 : code === -1 ? small(v) : code === -2 ? v >= 0 : v === code);

/** บีบช่วงที่เป็นไปได้ของทุกช่องในสองแท็บพร้อมกัน จนไม่ขยับ */
function attack(tabs) {
  const R = new Map(), lines = [];
  for (const [t, p] of Object.entries(tabs)) {
    const { cells, lines: L } = view(p);
    for (const [k, code] of Object.entries(cells)) R.set(`${t}:${k}`, code === -2 ? [0, 1e6] : code === -1 ? [1, 4] : [code, code]);
    for (const [a, parts] of L) { lines.push([`${t}:${a}`, parts.map(k => `${t}:${k}`)]); lines.at(-1).flat().forEach(k => R.has(k) || R.set(k, [0, 1e6])); }
  }
  const masked = [...R].filter(([, [a, b]]) => a !== b).map(([k]) => k);
  for (const i of range(3)) lines.push([`t:w.${i}.s`, [`w:w.${i}.n`]]); // สิ้นเมื่อวาน = ต้นวันนี้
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

/** จำนวนชุดหนึ่งต้องบวกลงตัวทุกยอดและให้หน้าเว็บเหมือนเดิมทุกเลข */
function assertFits(p, at, note) {
  const { cells, lines } = view(p);
  for (const [k, code] of Object.entries(cells)) assert.ok(matches(code, at(k)), `${note}: ${k}=${at(k)} แต่แสดง ${code}`);
  for (const [t, parts] of lines) { parts.forEach(k => assert.ok(at(k) >= 0, `${note}: ${k} ติดลบ`)); assert.equal(at(t), sum(parts.map(at)), `${note}: ยอดรวม ${t}`); }
}

for (const [perDay, runs] of [[5, 6], [12, 6], [30, 6], [80, 5], [200, 3]]) test(`/details, ${perDay} visits a day: every 1-4 group on both tabs has another possible answer`, async t => {
  let groups = 0, open = 0;
  for (const s of range(runs)) {
    const { tabs, engines } = await pages(t, hospital(500 + s * 13 + perDay, perDay)), note = `n=${perDay} seed=${s}`;
    assert.deepEqual(attack(tabs), [], note);
    for (const [tab, p] of Object.entries(tabs)) {
      const S = engines[tab];
      assertAggregate(p, wordsFor(WARDS));
      assert.equal(p.balanced, true);
      assertFits(p, k => S.cells.get(k).v, `${note} จำนวนจริง`);
      for (const c of S.list) {
        groups++;
        if (!c.proof) { open++; continue; }
        const other = k => { const x = S.cells.get(k); return x.v + (c.proof.d.get(x) || 0); };
        assert.ok(small(other(c.key)) && other(c.key) !== c.v);
        assertFits(p, other, `${note} ${tab}:${c.key}`);
      }
    }
  }
  assert.ok(groups > 100 && open <= groups / 1000, `พิสูจน์ไม่ได้ ${open}/${groups}`);
});

test("without the joint guard the same attack does find 1-4 groups", async t => {
  let found = 0;
  for (const s of range(4)) found += attack((await pages(t, hospital(500 + s, 30), false)).tabs).length;
  assert.ok(found > 20, `พบ ${found}`);
});

test("the headline totals stay readable on an ordinary day", async t => {
  let shown = 0, all = 0;
  for (const s of range(4)) for (const p of Object.values((await pages(t, hospital(900 + s, 80))).tabs)) {
    const big = [p.clin[0].n, p.clin[1].n, p.clin[2].n, p.ward.used, p.total.wait, p.total.appt];
    all += big.length; shown += big.filter(v => v >= 0).length;
  }
  assert.ok(shown >= all * 0.9, `ยอดหลักที่ยังเห็น ${shown}/${all}`);
});

test("totals from separate queries may differ by a visit: still a report, still hidden", async t => {
  const data = hospital(77, 30), q = answer(data);
  const late = async (sql, args) => { const rows = await q(sql, args); return /THEN 'OPD'/.test(sql) ? [...rows, { g: "OPD", s: 1, n: 1 }] : rows; };
  const p = await buildReport(late, TODAY, addDays(TODAY, 1), WARDS);
  assert.equal(p.balanced, false);
  assertAggregate(p, wordsFor(WARDS));
  assert.ok(!JSON.stringify(p, (k, v) => (k === "rows" ? v.map(x => [x[1], x[3], x[4]]) : v)).match(/[[:,][1-4][,\]}]/), "มีเลข 1-4 หลุดออกมา");
});
