import test from "node:test";
import assert from "node:assert/strict";
import { createOrigin, goodOriginKey, originOf } from "../nyflow-insight/app/origin.mjs";
import { overview } from "../nyflow-insight/app/overview.mjs";

const day = "2026-12-25", key = "k".repeat(40);
const body = (opd, unspecified, date = day) => ({ date, by_origin: { walk_in: 1, opd, other_unit: 0, other_hospital: 0, unspecified } });
const answer = (b, status = 200) => async () => ({ ok: status === 200, status, json: async () => b });

test("key format", () => {
  assert.ok(goodOriginKey(key));
  for (const bad of ["", undefined, "k".repeat(31), "k".repeat(129), "k".repeat(39) + "\n"]) assert.ok(!goodOriginKey(bad));
});
test("small counts are never shown", () => {
  for (const n of [1, 2, 3, 4]) {
    assert.deepEqual(originOf(body(n, n), day, "exact"), { opd: -1, unspecified: -1 });
    assert.equal(originOf(body(n, 0), day, "round5").opd, originOf(body(0, 0), day, "round5").opd);
  }
  assert.deepEqual(originOf(body(7, 0), day, "exact"), { opd: 7, unspecified: 0 });
  assert.equal(originOf(body(12, 0), day, "round5").opd, 10);
});
test("refuse another day and wrong shapes", () => {
  for (const b of [null, {}, body(1, 1, "2026-12-24"), body("7", 0), body(-1, 0), body(1.5, 0), body(7, undefined), body(1e6, 0)])
    assert.equal(originOf(b, day, "exact"), null);
});
test("off without a key: no request", async () => {
  const o = createOrigin({ key: "", mode: "exact", now: () => day + " 10:00", log() {}, every: 5, get: () => assert.fail("asked") });
  await o.refresh();
  assert.deepEqual(o.view(), { on: false });
});
test("failure never throws, keeps the last figure only while fresh, logs once and no key", async () => {
  let get = answer(body(7, 5)), clock = day + " 10:00";
  const logs = [], o = createOrigin({ key, mode: "exact", now: () => clock, log: (...a) => logs.push(a), every: 5, get: (...a) => get(...a) });
  assert.deepEqual(o.view(), { on: true, ok: false });
  await o.refresh();
  assert.deepEqual(o.view(), { on: true, ok: true, at: clock, opd: 7, unspecified: 5 });
  get = async () => { throw Object.assign(new Error("x " + key), { cause: { code: "ECONNREFUSED" } }); };
  await o.refresh(); await o.refresh();
  assert.equal(o.view().opd, 7);
  assert.deepEqual(logs, [["origin_failed", { code: "ECONNREFUSED" }]]);
  clock = "2026-12-26 00:01";
  assert.deepEqual(o.view(), { on: true, ok: false });
  get = answer({}, 401);
  await o.refresh();
  assert.equal(o.view().ok, false);
  get = answer(body(0, 0, "2026-12-26"));
  await o.refresh();
  assert.deepEqual([o.view().ok, logs.at(-1)[0]], [true, "origin_recovered"]);
});
test("stale after three missed rounds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const o = createOrigin({ key, mode: "exact", now: () => day + " 10:00", log() {}, every: 5, get: answer(body(7, 5)) });
  await o.refresh();
  t.mock.timers.tick(15 * 6e4); assert.equal(o.view().ok, true);
  t.mock.timers.tick(1); assert.equal(o.view().ok, false);
});
test("the overview keeps both ways of counting apart", () => {
  const status = { fetchedAt: day + " 10:00", now: day + " 10:03" };
  const report = { from: day, balanced: true, clin: [{ id: "all", n: 60 }, { id: "10100", n: 40 }, { id: "20100", n: 20 }], wait: [], er: [], ward: null };
  const plain = overview(report, status, true), on = overview(report, status, true, { on: true, ok: true, opd: 7, unspecified: 5, at: "x" });
  assert.deepEqual(on.visits, plain.visits);
  assert.deepEqual(on.origin, { ok: true, opd: 7 });
  assert.ok(!("origin" in plain) && !("origin" in overview(report, status, true, { on: false })));
  assert.equal(overview(report, status, true, { on: true, ok: true, opd: -1 }).origin.opd, null);
  assert.deepEqual(overview(report, status, true, { on: true, ok: false }).origin, { ok: false });
});
