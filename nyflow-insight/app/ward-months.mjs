// ผู้ป่วยในของรายงานรายเดือน: ยอดสิ้นเดือนนี้คือยอดต้นเดือนหน้า คนที่เปิดสองเดือนติดกันจึงบวกลบหากลุ่ม 1-4 ได้
//   1) ยอดของแต่ละคืนตัดสินจากยอดของคืนนั้นอย่างเดียว เดือนก่อนกับเดือนหลังจึงซ่อนตรงกันเสมอ ไม่ว่าเปิดเดือนไหนก่อน
//   2) กลุ่ม 1-4 ทุกกลุ่มของคืนนั้นมียอดชุดอื่นที่เป็นไปได้หนึ่งชุด รับใหม่และจำหน่ายของทั้งสองเดือนต้องไม่ขัดกับชุดนั้น
// แต่ละเดือนจึงคิดเองได้โดยไม่ต้องดึงเดือนอื่น และปลอดภัยไม่ว่าเก็บไว้กี่เดือน
import { Suppressor, mask } from "./suppress.mjs";

const small = v => v > 0 && v < 5;
/** หน้าเลือกวันบอกยอดของคืนเดียวกันแบบปัดทีละ 5 ชุดอื่นจึงต้องปัดแล้วได้เลขเดิม */
const sameRound = v => (v < 5 ? { below: 5 } : v < 8 ? { min: 5, below: 8 } : { min: 5 * Math.round(v / 5) - 2, below: 5 * Math.round(v / 5) + 3 });

/** ยอดผู้ป่วยทุกหอ ณ สิ้นคืนหนึ่ง คืนเลขที่แสดง และ shifts: ผลต่างต่อหอของยอดชุดอื่น หนึ่งชุดต่อกลุ่ม 1-4 หนึ่งกลุ่ม */
export async function nightCodes(census, beds, round = sameRound) {
  const S = new Suppressor(), put = (k, v, pri) => S.cell(k, v, { any: true, pri, ...round(v) });
  census.forEach((n, i) => put(i, n, 2));
  S.line(put("used", beds.reduce((sum, i) => sum + census[i], 0), 3), beds);
  await S.secure();
  if (S.list.some(c => !c.proof)) return nightCodes(census, beds, () => ({})); // ปัดแล้วไม่มีชุดอื่นเลย: อย่างน้อยเดือนกับเดือนต้องหาไม่ได้
  return { n: census.map((_, i) => S.out(i)), used: S.out("used"), shifts: S.list.map(c => census.map((_, i) => c.proof.d.get(S.cells.get(i)) || 0)) };
}

/** รับใหม่ a และจำหน่าย d ของหอหนึ่ง: ซ่อนให้น้อยที่สุดโดย a - d ยังขยับได้ทุกค่าใน moves และกลุ่ม 1-4 ยังเป็นจำนวนอื่นได้ */
export function flowCodes(a, d, moves) {
  const fits = (v, x, hidden) => x === v || (x >= 0 && (hidden || (small(v) && small(x))));
  const can = (hideA, hideD, move) => {
    for (let x = Math.max(0, a - 4); x <= a + 4; x++) if ((move || x !== a) && fits(a, x, hideA) && fits(d, x - a + d - move, hideD)) return true;
    return false;
  };
  const need = moves.filter(Boolean).concat(small(a) || small(d) ? 0 : []);
  const one = d === 0 && a ? [[true, false], [false, true]] : [[false, true], [true, false]]; // ไม่มีเลย (0) เก็บไว้แสดงก่อน
  const [hideA, hideD] = [[false, false], ...one].find(h => need.every(move => can(...h, move))) || [true, true];
  return [hideA ? -2 : mask(a), hideD ? -2 : mask(d)];
}

/** เลขที่แสดงของหอผู้ป่วยทั้งเดือน start, end: ผู้ป่วยต้นและสิ้นเดือน, beds: ลำดับหอที่นับครองเตียง */
export async function monthWards({ start, end, admit, disch, beds }) {
  const [from, to] = [await nightCodes(start, beds), await nightCodes(end, beds)];
  const flows = end.map((_, i) => flowCodes(admit[i], disch[i], [...from.shifts.map(s => -s[i]), ...to.shifts.map(s => s[i])]));
  return { used: to.used, n: to.n, admit: flows.map(f => f[0]), disch: flows.map(f => f[1]) };
}
