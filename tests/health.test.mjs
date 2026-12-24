import test from "node:test";
import assert from "node:assert/strict";
import { statusOf, healthWord, replicaLag, complete, hiwinBadge } from "../nyflow-insight/app/health.mjs";
import { buildReport } from "../nyflow-insight/app/report.mjs";
import { unsafeGrants } from "../nyflow-insight/app/db.mjs";

const now = Date.parse("2026-12-22T11:00:00+07:00");
const opt = { error: null, now, every: 5, staleDay: 30, staleNight: 120, lagMax: 15 };
const st = (latest, lag) => statusOf({ ...opt, state: { fetchedAt: "2026-12-22 10:59", latest, lag } });
const good = { balanced: true, missing: [] };

test("replica paused while the API still answers is stale even right after an event", () => {
  assert.equal(healthWord(st("2026-12-22 10:58", -1), good), "stale");
  assert.equal(healthWord(st("2026-12-22 10:58", 3600), good), "stale");
});
test("a quiet period alone is not a failure when the replica is known to be caught up", () => {
  assert.equal(healthWord(st("2026-12-22 06:00", 0), good), "ok");
});
test("unknown lag stays unknown and still warns on old events", () => {
  assert.equal(st("2026-12-22 10:58", undefined).lag, null);
  assert.equal(healthWord(st("2026-12-22 06:00", null), good), "stale");
});
test("replica lag: no permission or not a replica = unknown, stopped = -1, lost connection is an error", async () => {
  const deny = Object.assign(new Error("x"), { code: "ER_SPECIFIC_ACCESS_DENIED_ERROR" });
  assert.equal(await replicaLag(async () => { throw deny; }), null);
  assert.equal(await replicaLag(async () => []), null);
  assert.equal(await replicaLag(async () => [{ Seconds_Behind_Master: 7 }]), 7);
  assert.equal(await replicaLag(async () => [{ Seconds_Behind_Master: 7 }, { Seconds_Behind_Master: null }]), -1);
  await assert.rejects(replicaLag(async () => { throw Object.assign(new Error("x"), { fatal: true }); }));
});
test("status-only replication privileges are allowed, control privileges are not", () => {
  assert.deepEqual(unsafeGrants(["GRANT REPLICATION CLIENT ON *.* TO `a`@`b`", "GRANT SLAVE MONITOR ON *.* TO `a`@`b`"]), []);
  assert.deepEqual(unsafeGrants(["GRANT REPLICATION SLAVE, SUPER ON *.* TO `a`@`b`"]), ["REPLICATION SLAVE", "SUPER"]);
});
const q = skip => async sql => {
  if (skip.some(k => sql.includes(k))) throw Object.assign(new Error("x"), { code: "ER_NO_SUCH_TABLE" });
  if (sql.includes("HOUR(")) return [{ d: "2026-12-22", h: 9, c: "10100", n: 20 }];
  if (sql.includes("ovstost")) return [{ g: "OPD", s: 1, n: 20 }];
  if (sql.includes("oapp")) return [{ d: "2026-12-22", a: 10, n: 20 }];
  return /q4u_queue|optriage|FROM ipt/.test(sql) ? [] : [{ v: 0, r: 0, t: 0 }];
};
test("partial report is never all-valid, and unchecked totals are not called balanced", async () => {
  const build = skip => buildReport(q(skip), "2026-12-22", "2026-12-23", []);
  const full = await build([]), noAppt = await build(["oapp"]), noLab = await build(["lbbk"]);
  assert.equal(full.balanced, true); assert.ok(complete(full));
  assert.equal(noAppt.balanced, null); assert.deepEqual(noAppt.missing, ["appt"]);
  assert.equal(noLab.balanced, true);
  for (const r of [noAppt, noLab, { ...good, balanced: false }, null]) assert.equal(healthWord(st("2026-12-22 10:58", 0), r), "partial");
});

test("HiWin badge is green only when the fetch worked, is fresh and is complete", () => {
  const badge = (over, today = good, tried = true) => {
    const { error = null, ...state } = over;
    return hiwinBadge(statusOf({ ...opt, error, state: { fetchedAt: "2026-12-22 10:59", latest: "2026-12-22 10:58", lag: 0, ...state } }), today, { demo: false, tried });
  };
  assert.deepEqual(badge({}), { state: "ok", at: "2026-12-22 10:59", now: "2026-12-22 11:00", demo: false });
  assert.equal(badge({}, { ...good, missing: ["lab"] }).state, "partial");
  const late = badge({ lag: null, latest: "2026-12-22 08:50" });
  assert.deepEqual([late.state, late.at], ["late", "2026-12-22 08:50"]);
  assert.equal(badge({ lag: -1 }).state, "late");
  for (const error of ["network", "login", "writable", "other"]) {
    const down = badge({ error, fetchedAt: "2026-12-22 08:40" });
    assert.deepEqual([down.state, down.at], ["down", "2026-12-22 08:40"]);
    assert.ok(!JSON.stringify(down).includes(error), "/health เปิดได้โดยไม่ใส่รหัส ต้องไม่บอกสาเหตุ");
  }
  assert.equal(badge({ fetchedAt: "2026-12-22 08:40" }).state, "down");
  assert.equal(badge({ fetchedAt: "2026-12-22 08:40" }, good, false).state, "waiting");
  assert.equal(badge({ fetchedAt: null, latest: null }).state, "waiting");
  assert.deepEqual([badge({ fetchedAt: null, error: "network" }).state, badge({ fetchedAt: null, error: "network" }).at], ["down", null]);
});
