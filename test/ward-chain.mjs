// คนที่เก็บรายงานหลายช่วงที่ต่อกันไว้ รู้อะไรเกี่ยวกับหอผู้ป่วยบ้าง: ไล่ทุกจำนวนที่เป็นไปได้โดยไม่ใช้โค้ดซ่อนเลขของโปรแกรม
// กติกาที่คนดูรู้: ยอดสิ้นช่วงก่อน + รับใหม่ = ยอดสิ้นช่วงนี้ + จำหน่าย และยอดครองเตียง = ผลบวกของหอที่มีเตียง
const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
const small = v => v > 0 && v < 5;
const WIDE = 5; // ช่องที่ซ่อนลองห่างจากค่าจริงได้เท่านี้ ลองแคบกว่าจริงทำให้ฟ้องเกินได้ แต่ไม่ทำให้รอดการตรวจ

/** จำนวน n เป็นไปได้ไหมเมื่อคนดูเห็นรหัส code, round = หน้าที่ปัดทีละ 5 */
export function fits(code, n, round = false) {
  if (code === -2) return true;
  if (code === -1) return small(n);
  if (code === -3) return n < 5;
  return round && code > 0 ? (code === 5 ? n >= 5 && n < 8 : Math.abs(n - code) <= 2) : n === code;
}

/**
 * truth.n[t][i]: ผู้ป่วยจริงของหอ i ที่รอยต่อ t, truth.a[t][i], truth.d[t][i]: รับใหม่และจำหน่ายจริงของช่วง t (รอยต่อ t ถึง t+1)
 * seen[t] = [{ n, used, round }]: ทุกหน้าที่แสดงยอด ณ รอยต่อ t, move[t] = { a, d }: เลขที่แสดงของช่วง t
 * day[t] = { a, d }: เลขที่แสดงของวันสุดท้ายในช่วง t (ปัดทีละ 5)
 * คืนชื่อกลุ่ม 1-4 ที่เหลือคำตอบเดียว โยน error ถ้าเลขที่แสดงขัดกับค่าจริง
 */
export function solveWards({ beds, truth, seen, move, day = [] }) {
  const K = beds.length, T = truth.n.length;
  const dom = truth.n.map((row, t) => row.map((v, i) => range(Math.max(0, v - WIDE), v + WIDE).filter(x => seen[t].every(s => fits(s.n[i], x, s.round)))));
  dom.forEach((row, t) => row.forEach((x, i) => { if (!x.includes(truth.n[t][i])) throw new Error(`เลขที่แสดงขัดกับค่าจริง: n.${t}.${i}`); }));
  // ชุดยอดของทั้งโรงพยาบาล ณ รอยต่อหนึ่ง เก็บเป็นตาราง ตำแหน่งในตารางบอกจำนวนของทุกหอ
  const lens = t => dom[t].map(x => x.length), size = ls => ls.reduce((a, b) => a * b, 1);
  const steps = ls => ls.map((_, i) => size(ls.slice(0, i))), at = (c, i, ls, st) => Math.floor(c / st[i]) % ls[i];
  const okAt = range(0, T - 1).map(t => {
    const ls = lens(t), st = steps(ls);
    return Uint8Array.from({ length: size(ls) }, (_, c) => {
      const used = beds.reduce((sum, b, i) => sum + (b ? dom[t][i][at(c, i, ls, st)] : 0), 0);
      return seen[t].every(s => fits(s.used, used, s.round)) ? 1 : 0;
    });
  });
  // รับใหม่ที่เป็นไปได้ของหอ i ช่วง t เมื่อยอดเปลี่ยนจาก x เป็น y
  const admits = (t, i, x, y) => range(0, truth.a[t][i] + 3 * WIDE).filter(a => {
    const d = x + a - y;
    if (d < 0 || !fits(move[t].a[i], a) || !fits(move[t].d[i], d)) return false;
    return !day[t] || range(0, a).some(p => fits(day[t].a[i], p, true) && range(0, d).some(q => fits(day[t].d[i], q, true) && y + q - p >= 0));
  });
  const link = move.map((_, t) => beds.map((_, i) => dom[t][i].map(x => dom[t + 1][i].map(y => admits(t, i, x, y)))));
  /** เปลี่ยนหอ i ของตารางจากยอดของรอยต่อหนึ่งเป็นยอดของอีกรอยต่อ */
  const turn = (set, ls, i, to, can) => {
    const st = steps(ls), out = new Uint8Array(size(ls) / ls[i] * to);
    for (let c = 0; c < set.length; c++) if (set[c]) {
      const x = at(c, i, ls, st), base = (c % st[i]) + Math.floor(c / (st[i] * ls[i])) * st[i] * to;
      for (let y = 0; y < to; y++) if (can(x, y)) out[base + y * st[i]] = 1;
    }
    return [out, ls.map((l, j) => (j === i ? to : l))];
  };
  const walk = (set, t, u, skip = -1) => beds.reduce((cur, _, i) => i === skip ? cur
    : turn(...cur, i, dom[u][i].length, (x, y) => (u > t ? link[t][i][x][y] : link[u][i][y][x]).length > 0), [set, lens(t)]);
  const and = (a, b) => a.map((v, i) => v & b[i]);
  const F = [okAt[0]], B = [];
  for (let t = 1; t < T; t++) F[t] = and(okAt[t], walk(F[t - 1], t - 1, t)[0]);
  B[T - 1] = okAt[T - 1];
  for (let t = T - 2; t >= 0; t--) B[t] = and(okAt[t], walk(B[t + 1], t + 1, t)[0]);

  const leaks = [];
  const check = (name, v, set) => {
    if (!set.has(v)) throw new Error(`เลขที่แสดงขัดกับค่าจริง: ${name}`);
    if (small(v) && set.size === 1) leaks.push(name);
  };
  for (let t = 0; t < T; t++) if (seen[t].length) {
    const alive = and(F[t], B[t]), ls = lens(t), st = steps(ls);
    beds.forEach((_, i) => {
      const set = new Set();
      alive.forEach((ok, c) => { if (ok) set.add(dom[t][i][at(c, i, ls, st)]); });
      check(`n.${t}.${i}`, truth.n[t][i], set);
    });
  }
  move.forEach((_, t) => beds.forEach((_, i) => {
    const [mid, ls] = walk(F[t], t, t + 1, i), st = steps(ls), to = dom[t + 1][i].length, A = new Set(), D = new Set();
    const pair = new Set();
    mid.forEach((ok, c) => {
      if (!ok) return;
      const x = at(c, i, ls, st), base = (c % st[i]) + Math.floor(c / (st[i] * ls[i])) * st[i] * to;
      for (let y = 0; y < to; y++) if (B[t + 1][base + y * st[i]]) pair.add(x * to + y);
    });
    for (const p of pair) {
      const x = Math.floor(p / to), y = p % to;
      for (const a of link[t][i][x][y]) { A.add(a); D.add(dom[t][i][x] + a - dom[t + 1][i][y]); }
    }
    check(`a.${t}.${i}`, truth.a[t][i], A); check(`d.${t}.${i}`, truth.d[t][i], D);
  }));
  return leaks;
}
