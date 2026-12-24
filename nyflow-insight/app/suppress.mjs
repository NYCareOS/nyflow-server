// ซ่อนกลุ่ม 1-4 ครั้งแบบทั้งชุด: ตัวเลขในหน้า /details และ Journey บวกลบกันได้หลายทาง ซ่อนทีละช่องจึงไม่พอ
// หลักการ: กลุ่ม 1-4 ถือว่าปลอดภัยเมื่อหาจำนวนอื่นมาแทนได้จริง โดยทุกยอดที่แสดงยังออกมาเหมือนเดิมทุกตัว
// (คนดูจึงแยกไม่ออกว่าเป็นกี่ครั้ง) ถ้าหาไม่ได้ ซ่อนยอดอื่นเพิ่มจนหาได้
const BUDGET = 1000; // เพดานการค้นต่อครั้ง

// ลำดับลองช่อง: NEAR ชอบช่องที่กระทบยอดอื่นน้อย, BIG ชอบช่องที่มีคนมาก สองแบบเก่งคนละกรณี
const NEAR = (extra, c, rest) => extra + c.on.length + 2 * c.shares.length + 3 * rest;
const BIG = (extra, c) => 10 * extra + c.on.length - c.v / 100;

const small = v => v > 0 && v < 5;
export const mask = v => (small(v) ? -1 : v);

/**
 * สัดส่วนเป็นจำนวนเต็มเสมอ (assertAggregate ไม่รับทศนิยม)
 * bound: 0 = ค่าจริงปัดเศษ, 1 = อย่างน้อย pct, -1 = ไม่เกิน pct, 2 = ประมาณ
 * hid: มีข้อมูลแต่ซ่อน; level: 0 ละเอียด, 1 หยาบ (ทีละ 5), 2 ซ่อน
 * merge: ไม่บอกว่าฝั่งใดเป็น 0 หรือ 1-4 (ใช้กับวันนี้) หยาบกว่าแบบปกติเสมอ การซ่อนที่คำนวณไว้จึงยังใช้ได้
 */
export function shareOut(yes, no, level = 0, merge = false) {
  const n = yes + no, out = (pct, bound = 0) => ({ pct, bound, hid: false }), hidden = { pct: null, bound: 0, hid: true };
  if (level === 2) return hidden;
  if (level === 1) { // คิดต่อจากแบบละเอียดเท่านั้น สิ่งที่แยกไม่ออกในแบบละเอียดจึงแยกไม่ออกในแบบหยาบด้วย
    const x = shareOut(yes, no, 0, merge);
    if (x.pct === null || (!x.bound && x.pct % 100 === 0)) return x;
    if (x.bound) return out(5 * (x.bound > 0 ? Math.floor(x.pct / 5) : Math.ceil(x.pct / 5)), x.bound);
    return out(Math.min(95, Math.max(5, 5 * Math.round(x.pct / 5))), 2);
  }
  if (merge && n < 9) return hidden;
  if (n === 0) return out(null);
  if (n < 5) return hidden;
  if (no === 0 && !merge) return out(100);
  if (yes === 0 && !merge) return out(0);
  if (n < 9) return hidden; // กลุ่ม 5-8 ครั้ง ขอบเขตแคบจนเดาจำนวนได้
  if (no < 5) return out(Math.floor((100 * (n - 4)) / n), 1);
  if (yes < 5) return out(Math.ceil(400 / n), -1);
  // ปัดเศษแล้วต้องไม่กลายเป็น 0% หรือ 100% ทั้งที่มีทั้งสองฝั่ง
  return out(Math.min(99, Math.max(1, Math.round((100 * yes) / n))));
}
const sameShare = (a, b) => a.pct === b.pct && a.bound === b.bound && a.hid === b.hid;

export class Suppressor {
  merge = false; // ใช้เฉพาะตอนส่งออกสัดส่วน ดู shareOut
  constructor() { this.cells = new Map(); this.lines = []; this.shares = []; this.items = []; }

  /**
   * v: จำนวนจริง, opt.pri: แสดงในหน้านี้ (เลขน้อยถูกซ่อนเพิ่มก่อน), opt.known: รหัสที่หน้าอื่นแสดงไปแล้ว จึงซ่อนเพิ่มไม่ได้
   * opt.size: หน้าเว็บแสดงค่ากลางเมื่อครบ 5 ครั้ง คนดูจึงรู้ว่าถึง 5 หรือไม่, opt.free: ไม่ใช่กลุ่มที่ต้องปกป้อง
   * opt.min, opt.below: หน้าเว็บบอกว่ายอดถึงเกณฑ์นี้หรือไม่ คำตอบอื่นจึงต้องอยู่ฝั่งเดียวกัน
   * opt.any: ไม่มีหน้าไหนแสดงค่าเวลาของช่องนี้ เมื่อซ่อนแล้วจึงเป็นจำนวนใดก็ได้
   */
  cell(key, v, opt = {}) {
    const c = { key, v, level: 0, max: 0, on: [], shares: [], shown: opt.pri !== undefined, ...opt };
    if (c.shown && c.known === undefined) { c.max = 1; this.items.push(c); }
    this.cells.set(key, c);
    return key;
  }
  /** ยอดรวม = ผลบวกส่วนย่อย (exact = false: ยอดมาจากคนละคำสั่ง อาจเหลื่อมกันได้ การค้นใช้เฉพาะผลต่างจึงยังถูก) */
  line(total, parts, exact = true) {
    const l = [[this.cells.get(total), 1], ...parts.map(k => [this.cells.get(k), -1])];
    if (exact && l.reduce((s, [c, w]) => s + w * c.v, 0)) throw new Error(`ยอดไม่ตรงกัน: ${total}`);
    this.lines.push(l);
    l.forEach(([c, w]) => c.on.push([this.lines.length - 1, w]));
  }
  share(key, yes, no, pri) {
    const s = { key, yes: this.cells.get(yes), no: this.cells.get(no), level: 0, max: 2, pri };
    s.yes.shares.push(s); s.no.shares.push(s);
    this.shares.push(s); this.items.push(s); this.cells.set(key, s);
  }

  /** ระดับการซ่อนต่ำสุดที่ช่อง c เป็น x ได้โดยเลขที่แสดงไม่เปลี่ยน (Infinity = เป็นไปไม่ได้) */
  levelFor(c, x) {
    if (x === c.v) return 0;
    if (x < 0 || x < c.min || x >= c.below || (!c.any && c.v > 4 && x < 5) || (c.size && c.v < 5 && x > 4)) return Infinity;
    if (c.known !== undefined) return c.known === null || (c.known === -1 && small(x)) || (c.known === -2 && (c.any || small(c.v) || !small(x))) ? 0 : Infinity;
    if (!c.shown || (small(c.v) && small(x))) return 0;
    return c.any || small(c.v) || !small(x) ? 1 : Infinity;
  }
  /** ราคาของการซ่อนเพิ่ม: ยอดสำคัญแพงกว่า ช่องที่ซ่อนอยู่แล้วไม่เสียเพิ่ม */
  price(i, level) {
    let sum = 0;
    for (let l = i.level + 1; l <= level; l++) sum += 2 ** i.pri * (l === 2 ? 8 : 1) + (i.v === 0 ? 2 : 0);
    return sum;
  }

  /**
   * หาจำนวนชุดอื่นที่ช่อง c เป็น x โดยทุกยอดยังบวกกันลงตัว เลือกชุดที่ต้องซ่อนเพิ่มน้อยที่สุด
   * คืน { cost, d: จำนวนที่เปลี่ยนต่อช่อง, up: ระดับการซ่อนที่ต้องใช้ } หรือ null; limit: ไม่สนใจชุดที่แพงถึงเท่านี้
   */
  witness(...a) {
    const g = this.search(...a);
    let r;
    do r = g.next(); while (!r.done);
    return r.value;
  }
  /** ตัวค้นของ witness หยุดพักได้ทุก 200 ขั้น การค้นยาวจึงไม่กันงานอื่นของเซิร์ฟเวอร์ เช่น รับสแกน */
  *search(c, x, limit = Infinity, budget = BUDGET, order = NEAR) {
    const first = this.levelFor(c, x);
    if (first === Infinity) return null;
    const d = new Map([[c, x - c.v]]), off = new Map();
    const add = (cell, n) => { for (const [i, w] of cell.on) { const y = (off.get(i) || 0) + w * n; if (y) off.set(i, y); else off.delete(i); } };
    const self = this;
    let left = budget, best = null;
    const finish = cost => {
      const up = new Map();
      cost += this.liftShares(d, up);
      if (cost >= limit) return;
      for (const [k, n] of d) { const l = this.levelFor(k, k.v + n); if (l > k.level) up.set(k, l); }
      best = { cost, d: new Map(d), up }; limit = cost;
    };
    const go = function* (cost) {
      if (left-- <= 0 || cost >= limit) return;
      if (left % 200 === 0) yield;
      if (!off.size) return finish(cost);
      let opts = null;
      for (const [i, gap] of off) {
        const now = [];
        for (const [cell, w] of self.lines[i]) {
          if (d.has(cell)) continue;
          for (let n = Math.abs(gap), sg = -Math.sign(gap) * w; n > 0; n--) {
            const l = self.levelFor(cell, cell.v + sg * n);
            if (l === Infinity) continue;
            const extra = self.price(cell, l);
            if (cost + extra < limit) now.push([cell, sg * n, extra, order(extra, cell, Math.abs(gap) - n)]);
          }
        }
        if (!now.length) return;
        if (!opts || now.length < opts.length) opts = now;
        if (opts.length === 1) break;
      }
      opts.sort((a, b) => a[3] - b[3]);
      for (const [cell, n, extra] of opts) {
        d.set(cell, n); add(cell, n);
        yield* go(cost + extra);
        d.delete(cell); add(cell, -n);
        if (limit === 0 || left <= 0) return;
      }
    };
    add(c, x - c.v);
    yield* go(this.price(c, first));
    return best;
  }

  /** สัดส่วนที่ต้องหยาบขึ้นเมื่อจำนวนเปลี่ยนตาม d: ใส่ระดับใหม่ใน up แล้วคืนราคา */
  liftShares(d, up) {
    const at = cell => cell.v + (d.get(cell) || 0);
    let cost = 0;
    for (const s of new Set([...d.keys()].flatMap(k => k.shares))) {
      let l = s.level;
      while (l < 2 && !sameShare(shareOut(s.yes.v, s.no.v, l), shareOut(at(s.yes), at(s.no), l))) l++;
      if (l > s.level) { up.set(s, l); cost += this.price(s, l); }
    }
    return cost;
  }
  /**
   * หาคำตอบอื่นของช่อง c แบบสลับคน: เพิ่มครั้งแบบเดียวกับที่มีอยู่หนึ่งครั้ง แล้วเอาครั้งอื่นออกหนึ่งครั้ง (หรือกลับกัน)
   * ทุกยอดจึงบวกกันลงตัวเสมอ เจอเร็วกว่าไล่ทีละช่อง เมื่อหน่วยเล็กมีครั้งเดียวแต่โยงหลายยอด
   * people: ช่องที่แต่ละครั้งถูกนับ (Set ของช่อง)
   */
  *swap(c, people) {
    const none = new Set(), has = people.filter(p => p.has(c)), others = [none, ...people.filter(p => !p.has(c))];
    let best = null, n = 0;
    for (const a of has) for (const b of others) for (const sign of [1, -1]) {
      if (++n % 200 === 0) yield;
      if (c.v + sign < 1 || c.v + sign > 4) continue;
      const d = new Map(), up = new Map();
      let cost = 0;
      const limit = best ? best.cost : Infinity;
      for (const [from, not, w] of [[a, b, sign], [b, a, -sign]]) for (const k of from) if (cost < limit && !not.has(k)) {
        const l = this.levelFor(k, k.v + w);
        d.set(k, w);
        if (l > k.level) { up.set(k, l); cost += l === Infinity ? l : this.price(k, l); }
      }
      if (cost < limit) cost += this.liftShares(d, up);
      if (cost < limit) best = { cost, d, up };
    }
    return best;
  }

  /** ซ่อนเพิ่มจนทุกกลุ่ม 1-4 ปลอดภัย แล้วคืนยอดที่ซ่อนเกินจำเป็น (คืนคิวให้งานอื่นของเซิร์ฟเวอร์เป็นระยะ)
   *  people: ตัวสร้างรายการสำหรับ swap เรียกเมื่อยังมีช่องที่หาไม่ได้เท่านั้น */
  async secure(people) {
    let t = Date.now();
    const rest = async () => { if (Date.now() - t > 20) { await new Promise(setImmediate); t = Date.now(); } };
    const run = async g => {
      let r;
      do { r = g.next(); await rest(); } while (!r.done);
      return r.value;
    };
    const seek = (...a) => run(this.search(...a));
    this.list = [...this.cells.values()].filter(c => c.on && !c.free && small(c.v));
    // วนซ้ำเฉพาะช่องที่ยังหาไม่ได้จนไม่คืบหน้า เพราะยอดที่ซ่อนไปแล้วเปลี่ยนได้โดยไม่เสียเพิ่ม ช่องที่เหลือจึงหาง่ายขึ้น
    // รอบท้ายค้นนานขึ้น
    let todo = this.list, before;
    for (const budget of [BUDGET, 20 * BUDGET, 100 * BUDGET]) {
      if (budget === 20 * BUDGET && todo.length && people) {
        const list = await run(people());
        for (const c of todo) {
          c.proof = await run(this.swap(c, list));
          if (c.proof) for (const [i, l] of c.proof.up) i.level = Math.max(i.level, l);
        }
        todo = todo.filter(c => !c.proof);
      }
      do {
        before = todo.length;
        for (const c of todo) for (const order of [NEAR, BIG]) if (!c.proof && (budget === BUDGET || c.known === undefined)) {
          let best = null;
          for (let x = 1; x < 5; x++) if (x !== c.v) {
            best = await seek(c, x, best ? best.cost : Infinity, budget, order) || best;
          }
          c.proof = best;
          if (best) for (const [i, l] of best.up) i.level = Math.max(i.level, l);
        }
        todo = todo.filter(c => !c.proof);
      } while (todo.length && todo.length < before);
    }
    // ที่ยังเหลือ: สมมติว่าซ่อนทุกยอดที่ซ่อนได้ ถ้ายังหาไม่ได้ แปลว่าหน้า /details บังคับค่าไว้แล้ว Journey ซ่อนเพิ่มก็ไม่ช่วย
    for (const c of todo) {
      const levels = this.items.map(i => i.level);
      for (const i of this.items) i.level = i.max;
      for (const x of [1, 2, 3, 4]) if (x !== c.v && !c.proof) { c.proof = await seek(c, x, Infinity, 5 * BUDGET); }
      this.items.forEach((i, n) => { i.level = levels[n]; });
      if (c.proof) for (const i of this.items) while (!this.holds(c.proof.d, i)) i.level++;
    }
    for (const i of this.items.filter(i => i.level).sort((a, b) => b.pri - a.pri)) while (i.level && this.relax(i)) await rest();
    return this;
  }
  /** ลองแสดงยอด i ละเอียดขึ้นหนึ่งระดับ ถ้าทุกกลุ่มยังปลอดภัยเท่าเดิมให้ใช้เลย */
  relax(i) {
    i.level--;
    const again = [];
    for (const c of this.list) {
      if (!c.proof || this.holds(c.proof.d, i)) continue;
      let proof = null;
      for (let x = 1; x < 5 && !proof; x++) if (x !== c.v) proof = this.witness(c, x, 1e-9);
      if (!proof) { i.level++; return false; }
      again.push([c, proof]);
    }
    for (const [c, proof] of again) c.proof = proof;
    return true;
  }
  /** จำนวนชุดอื่น d ยังทำให้ยอด i แสดงผลเหมือนเดิม */
  holds(d, i) {
    if (i.on) return !d.has(i) || this.levelFor(i, i.v + d.get(i)) <= i.level;
    return sameShare(shareOut(i.yes.v, i.no.v, i.level), shareOut(i.yes.v + (d.get(i.yes) || 0), i.no.v + (d.get(i.no) || 0), i.level));
  }

  /** ค่าที่ส่งออกได้: -1 = 1-4 ครั้ง, -2 = ซ่อน */
  out(key) {
    const c = this.cells.get(key);
    if (c.yes) return shareOut(c.yes.v, c.no.v, c.level, this.merge);
    if (c.known !== undefined && c.known !== null && c.known < 0) return c.known;
    return c.level ? -2 : mask(c.v);
  }
}
