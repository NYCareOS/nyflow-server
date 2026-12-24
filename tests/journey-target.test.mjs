// เกณฑ์ 120 นาทีนับจากลงทะเบียนถึงรับยา วัดจากคนที่สแกนที่ห้องยา (ข้อมูลสมมติทั้งหมด)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore, parseThai, receiveOf, scanView, thaiSec } from "../nyflow-insight/app/scan.mjs";
import { decide } from "../nyflow-insight/app/match.mjs";

const MIN = 6e4, DAY = 864e5, T0 = parseThai("2026-12-23 11:00:00"), TODAY = "2026-12-23";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "nyflow-target-"));
const fill = (n, v) => Array(n).fill(v), small = v => v > 0 && v < 5;
const rep = o => ({ updatedAt: null, days: Object.fromEntries(Object.entries(o).map(([d, n]) => [d, { pharmacy: { n } }])) });
const one = list => receiveOf(rep({ [TODAY]: list.length }), { [TODAY]: list }, [TODAY]);
const scan = (s, hn, i) => assert.equal(s.record("pharmacy", { code_type: "hn", code_value: hn, client_scan_id: `t${i}` }).http, 201);

test("total runs from registration to the scan, not from the prescription", () => {
  const free = { isUsed: () => false }, x = { id: "a", room: "pharmacy", at: T0 };
  const r = decide(free, new Set(), x, [{ v: 1, vt: thaiSec(T0 - 130 * MIN), k: 11, t: thaiSec(T0 - 20 * MIN) }]);
  assert.equal(r.wait, 20);
  assert.equal(r.total, 130);
});

test("exactly 120 minutes passes and 121 does not", () => {
  assert.equal(one([...fill(8, 120), ...fill(8, 121)]).pct, 50);
  assert.deepEqual(one(fill(6, 120)), { n: 6, days: 1, pct: 100, bound: 0, hid: false, med: 120, p25: 120, p75: 120, p80: 120 });
});

test("every 1-4 side has another count that shows exactly the same result", () => {
  for (let n = 5; n <= 150; n++) {
    const seen = new Map();
    for (let over = 0; over <= n; over++) {
      const r = one([...fill(n - over, 100), ...fill(over, 200)]), p = 100 * (n - over) / n, key = JSON.stringify(r);
      if (r.pct !== null) assert.ok(r.bound === 1 ? p >= r.pct : r.bound === -1 ? p <= r.pct : Math.abs(p - r.pct) <= .5, `n=${n} over=${over}`);
      seen.set(key, [...(seen.get(key) || []), over]);
    }
    for (const group of seen.values()) if (group.some(o => small(o) || small(n - o))) assert.ok(group.length >= 4, `n=${n} เดาได้: ${group}`);
  }
});

test("days without a full set of totals are left out, and fewer than 5 scans show nothing", () => {
  const r = receiveOf(rep({ a: 6, b: 7, c: 4, d: -1 }), { a: fill(6, 60), b: fill(5, 300), c: fill(4, 300), d: fill(3, 300) }, ["a", "b", "c", "d", "e"]);
  assert.deepEqual([r.n, r.days, r.pct], [6, 1, 100]);
  assert.equal(one(fill(4, 60)), null);
});

test("store keeps anonymous minutes only, survives a restart and reads an old queue file", () => {
  let now = T0; const dir = tmp(); let s = createStore({ dir, now: () => now });
  for (let i = 0; i < 6; i++) scan(s, String(7000 + i), i);
  s.settle(s.pending().map((x, i) => ({ id: x.id, wait: 10, total: 100 + 5 * i, keys: [["pharmacy", 100 + i]] })));
  assert.deepEqual(s.total(), { [TODAY]: [100, 105, 110, 115, 120, 125] });
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "scan-queue.json"), "utf8"), /"700\d"/);
  s = createStore({ dir, now: () => now });
  const v = scanView("ok", ["pharmacy"], s.report(), TODAY, { unsure: s.unsure(), total: s.total() });
  assert.equal(v.receive.today.n, 6);
  assert.equal(v.receive.today.hid, true); // 1 ใน 6 คนเกินเกณฑ์ ต้องไม่บอก
  assert.equal(v.receive.week, null);
  assert.equal(scanView("ok", ["er"], s.report(), TODAY).receive, null);
  now = T0 + 11 * DAY; s.settle([]); assert.equal(Object.keys(s.total()).length, 1, "ต้องอยู่จนคัดสัปดาห์ จ.-อา. ได้ แม้รอจับคู่ 3 วัน");
  now = T0 + 12 * DAY; s.settle([]);
  assert.deepEqual(s.total(), {});

  const old = tmp(), q = JSON.parse(fs.readFileSync(path.join(dir, "scan-queue.json"))); delete q.total;
  fs.writeFileSync(path.join(old, "scan-queue.json"), JSON.stringify(q));
  assert.deepEqual(createStore({ dir: old, now: () => now }).total(), {});
});

test("a closed day with 1-4 totals is deleted", () => {
  let now = T0; const s = createStore({ dir: tmp(), now: () => now });
  for (let i = 0; i < 3; i++) scan(s, String(8000 + i), `s${i}`);
  s.settle(s.pending().map(x => ({ id: x.id, wait: 5, total: 90 })));
  assert.equal(s.total()[TODAY].length, 3);
  now = T0 + 3 * DAY; s.settle([]);
  assert.deepEqual(s.total(), {});
});
