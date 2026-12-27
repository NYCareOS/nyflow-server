// สุ่มข้อมูลสมมติ แล้วลองคำนวณช่อง <5 ย้อนกลับจากทุกเลขที่หน้าเว็บได้รับ (วัดด้วย rank ไม่ใช้วิธีเดียวกับโปรแกรม)
import { buildReport, addDays } from "../nyflow-insight/app/report.mjs";
import { solveWards } from "./ward-chain.mjs";
let seed = 7; const R = n => (seed = (seed * 48271) % 2147483647) % n, P = 1000003;
const inv = a => { let r = 1, e = P - 2; a = ((a % P) + P) % P; while (e) { if (e & 1) r = r * a % P; a = a * a % P; e >>= 1; } return r; };
const rank = A => { A = A.map(r => [...r]); let k = 0; const w = A[0]?.length ?? 0;
  for (let c = 0; c < w && k < A.length; c++) { const p = A.findIndex((r, i) => i >= k && r[c]); if (p < 0) continue; [A[k], A[p]] = [A[p], A[k]]; const v = inv(A[k][c]);
    for (let i = k + 1; i < A.length; i++) if (A[i][c]) { const f = A[i][c] * v % P; for (let j = c; j < w; j++) A[i][j] = (((A[i][j] - f * A[k][j]) % P) + P) % P; } k++; } return k; };
const C = ["10100", "20100", "z0200", "40100", "c0100", "z0300", "x1"]; let small = 0, shown = 0, extra = 0, slow = 0;
for (let t = 0; t < 120; t++) {
  const nd = t % 2 ? 7 : 1, from = "2026-12-01", to = addDays(from, nd), N = [3, 12, 40, 120, 400, 2000][t % 6], T = {}, ad = (k, f) => { const s = JSON.stringify(k); T[s] = (T[s] ?? 0) + 1; };
  for (let i = 0; i < N; i++) { const d = addDays(from, R(nd)), c = C[Math.min(R(7), R(7))], g = { 10100: "OPD", 20100: "ER" }[c] ?? "OTHER"; ad(["visits", d, R(3) ? 8 + R(5) : R(24), c]); ad(["out", g, R(5)]); ad(["appt", d, R(4) ? 0 : 1]);
    if (c === "20100") ad(["er", String(1 + R(5)), R(4)]); if (c === "10100") ad(["wait", R(5)]); if (c === "40100") ad(["dent"]); }
  const E = Object.entries(T).map(([k, n]) => [...JSON.parse(k), n]), get = k => E.filter(x => x[0] === k);
  const q = async sql => sql.includes("q4u_queue") ? get("wait").map(([, b, n]) => ({ b, n })) : sql.includes("optriage") ? get("er").map(([, lv, b, n]) => ({ lv, b, n }))
    : sql.includes("oapp") ? [...new Set(get("appt").map(x => x[1]))].map(d => ({ d, a: sum(get("appt").filter(x => x[1] === d && x[2]).map(x => x[3])), n: sum(get("appt").filter(x => x[1] === d).map(x => x[3])) }))
    : sql.includes("HOUR(") ? get("visits").map(([, d, h, c, n]) => ({ d, h, c, n })) : sql.includes("ovstost") ? get("out").map(([, g, s, n]) => ({ g, s, n }))
    : sql.includes("FROM ipt") ? [] : sql.includes("dtdx") ? [{ v: sum(get("dent").map(x => x[1])), r: 0, t: 0 }] : [{ v: 0, r: 0, t: 0 }];
  const t0 = performance.now(), r = await buildReport(q, from, to, []); slow = Math.max(slow, performance.now() - t0);
  if (!r.balanced || r.missing.length) throw Error("balance " + r.missing);
  const V = [], L = [], v = x => V.push(x) - 1, line = (a, b) => L.push([a, b]), [all, ...cl] = r.clin.map(c => ({ id: c.id, n: v(c.n), day: c.day.map(v), hr: c.hr.map(v) })), by = i => cl.find(c => c.id === i).n;
  for (const c of [all, ...cl]) { line(c.n, c.day); line(c.n, c.hr); }
  line(all.n, cl.map(c => c.n)); all.day.forEach((x, i) => line(x, cl.map(c => c.day[i]))); all.hr.forEach((x, i) => line(x, cl.map(c => c.hr[i])));
  line(v(r.total.wait), r.wait.map(v)); const o = Object.fromEntries(Object.entries(r.out).map(([k, a]) => [k, a.map(v)]));
  line(by("10100"), o.OPD); line(by("20100"), o.ER); const ot = v(-9); line(ot, o.OTHER); line(ot, cl.filter(c => !["10100", "20100"].includes(c.id)).map(c => c.n));
  const er = r.er.map(x => x.slice(1).map(v)), e15 = r.er15.map(v); er.forEach(x => line(x[0], x.slice(1))); line(by("20100"), er.map(x => x[0])); line(by("20100"), e15);
  line(e15[0], er.flatMap(x => x.slice(1, 3))); line(e15[1], er.flatMap(x => x.slice(3)));
  const ap = r.appt.map(x => x.slice(1).map(v)); ap.forEach((x, i) => line(all.day[i], x)); line(v(r.total.appt), ap.map(x => x[0])); line(by("40100"), [v(r.dent.v)]);
  const H = V.map((x, i) => i).filter(i => V[i] < 0), A = L.map(([a, b]) => H.map(h => (b.includes(h) ? 1 : 0) - (a === h ? 1 : 0))).map(x => x.map(y => (y + P) % P)), k = rank(A);
  if (V.some((x, i) => x > 0 && x < 5)) throw Error("small value sent");
  H.forEach((h, j) => { if (V[h] === -1) { small++; if (A.some(x => x[j]) && rank(A.map(x => x.filter((_, i) => i !== j))) < k) throw Error(`round ${t} N ${N}: recoverable cell ${h}`); } });
  shown += V.filter(x => x > 0).length; extra += V.filter(x => x === -2).length;
}
// หอผู้ป่วย: ดูหน้า "วันนี้" กับ "7 วัน" พร้อมกันแล้วคำนวณย้อนกลับ (หน้าวันนี้รู้ว่าหน้า 7 วันแสดงอะไรไปแล้ว)
let wardSmall = 0, census = 0;
for (let t = 0; t < 3000; t++) {
  const W = [["02", "A", 40], ["03", "B", 40], ["01", "C", null]].map(([code, label, beds]) => ({ code, label, beds })), M = [3, 8, 30][t % 3];
  const s0 = W.map(() => R(M)), mv = [0, 1].map(v => W.map(() => [R(v ? 4 : M), 0])), s1 = [], s2 = [];
  W.forEach((_, i) => { mv[0][i][1] = R(s0[i] + mv[0][i][0] + 1); s1[i] = s0[i] + mv[0][i][0] - mv[0][i][1]; mv[1][i][1] = R(Math.min(4, s1[i] + mv[1][i][0] + 1)); s2[i] = s1[i] + mv[1][i][0] - mv[1][i][1]; });
  const at = { "2026-12-01": s0, "2026-12-08": s1, "2026-12-09": s2 }, rows = a => W.flatMap((w, i) => a[i] ? [{ w: w.code, n: a[i], old: 0 }] : []);
  const view = (from, to, m, before, chained) => buildReport(async (sql, p) => sql.includes("FROM ipt") ? rows(p.length === 3 ? at[p[0]] : m.map(x => x[sql.includes("dchdate>=? AND i.dchdate<?") ? 1 : 0])) : /HOUR|q4u_queue|optriage|oapp|ovstost/.test(sql) ? [] : [{ v: 0, r: 0, t: 0 }], from, to, W, () => {}, before, chained);
  const week = await view("2026-12-01", "2026-12-08", mv[0], null, true), [w, d] = [week, await view("2026-12-08", "2026-12-09", mv[1], week)].map(r => r.ward), V = [], L = [], v = x => V.push(x) - 1;
  const g = [w, d].map(x => ({ u: v(x.used), r: x.rows.map(y => [v(y[1]), v(y[3]), v(y[4])]) }));
  [[w, s1, mv[0]], [d, s2, mv[1]]].forEach(([x, s, m]) => x.rows.forEach((y, i) => [[y[1], s[i]], [y[3], m[i][0]], [y[4], m[i][1]]].forEach(([got, real]) => { if (got >= 0 ? got !== real || (got > 0 && got < 5) : got === -1 && !(real > 0 && real < 5)) throw Error("ward value"); })));
  for (const x of g) L.push([[x.u, -1], [x.r[0][0], 1], [x.r[1][0], 1]]);
  W.forEach((_, i) => L.push([[g[0].r[i][0], 1], [g[1].r[i][1], 1], [g[1].r[i][0], -1], [g[1].r[i][2], -1]]));
  const H = V.map((x, i) => i).filter(i => V[i] < 0), A = L.map(l => H.map(h => ((l.find(x => x[0] === h)?.[1] ?? 0) + P) % P)), k = rank(A);
  H.forEach((h, j) => { if (V[h] === -1) { wardSmall++; if (A.some(x => x[j]) && rank(A.map(x => x.filter((_, i) => i !== j))) < k) throw Error(`ward round ${t}: recoverable`); } });
  census += d.rows.filter((y, i) => s2[i] >= 5 && y[1] === s2[i]).length / Math.max(1, s2.filter(x => x >= 5).length) / 3000;
}
// รายงานรายเดือนและรายสัปดาห์ใช้กติกาเดียวกัน: เก็บไว้สี่ช่วงติดกันแล้วไล่ทุกจำนวนที่เป็นไปได้
const MONTHS = ["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"];
let monthSmall = 0;
for (let t = 0; t < 3000; t++) {
  const W = [["02", "A", 40], ["03", "B", 40], ["01", "C", null]].map(([code, label, beds]) => ({ code, label, beds })), M = [3, 8, 30][t % 3];
  const n = MONTHS.map(() => W.map(() => R(M))), more = MONTHS.map(() => W.map(() => R(M))), flow = s => MONTHS.slice(1).map((_, m) => W.map((_, i) => Math.max(0, s * (n[m + 1][i] - n[m][i])) + more[m][i])), a = flow(1), d = flow(-1);
  const rows = x => W.flatMap((w, i) => x[i] ? [{ w: w.code, n: x[i], old: 0 }] : []), seen = [[]], move = [];
  for (let m = 0; m < 4; m++) {
    const r = await buildReport(async (sql, p) => sql.includes("FROM ipt") ? rows(p.length === 3 ? n[MONTHS.indexOf(p[0])] : sql.includes("dchdate>=? AND i.dchdate<?") ? d[m] : a[m]) : /HOUR|q4u_queue|optriage|oapp|ovstost/.test(sql) ? [] : [{ v: 0, r: 0, t: 0 }], MONTHS[m], MONTHS[m + 1], W, () => {}, null, true);
    seen.push([{ n: r.ward.rows.map(y => y[1]), used: r.ward.used }]); move.push({ a: r.ward.rows.map(y => y[3]), d: r.ward.rows.map(y => y[4]) });
  }
  const leaks = solveWards({ beds: W.map(w => Boolean(w.beds)), truth: { n, a, d }, seen, move });
  if (leaks.length) throw Error(`month round ${t}: recoverable ${leaks}`);
  monthSmall += [...n.slice(1), ...a, ...d].flat().filter(x => x > 0 && x < 5).length;
}
console.log(`month fuzz PASS 3000 chains of 4 months, small ${monthSmall}`);
console.log(`ward fuzz PASS 3000 rounds, small ${wardSmall}, shown census rate ${census.toFixed(2)}`);
function sum(a) { return a.reduce((x, y) => x + y, 0); }
console.log(`fuzz PASS 120 rounds, small ${small}, extra hidden ${extra}, shown ${shown}, slowest ${slow.toFixed(0)} ms`);
