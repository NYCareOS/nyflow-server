import test from "node:test";
import assert from "node:assert/strict";
import { overview, overviewAccess } from "../nyflow-insight/app/overview.mjs";

const key = "b".repeat(48);
const source = "10.1.2.3";
const headers = { "x-nyflow-overview": key, "x-nyflow-source": source };
const config = { DASHBOARD_GATEWAY_KEY: key, DASHBOARD_ALLOWED_IPS: "192.168.0.5, 10.1.2.3" };
test("disabled by default", () => assert.equal(overviewAccess({})(headers), false));
test("requires both gateway and exact client IP", () => {
  const ok = overviewAccess(config);
  assert.ok(ok(headers));
  assert.ok(!ok({ ...headers, "x-nyflow-overview": "c".repeat(48) }));
  assert.ok(!ok({ "x-forwarded-for": source, "x-nyflow-source": source }));
  assert.ok(!ok({ ...headers, "x-nyflow-source": "10.1.2.30", "x-real-ip": source }));
});
test("reject invalid configuration", () => {
  for (const ip of ["*", "10.1.2.0/24", "0.0.0.0", "8.8.8.8", "172.32.0.1", "10.1.1.333"])
    assert.throws(() => overviewAccess({ ...config, DASHBOARD_ALLOWED_IPS: ip }));
  assert.throws(() => overviewAccess({ DASHBOARD_ALLOWED_IPS: source }));
});
const status = { fetchedAt: "2026-12-22 10:00", now: "2026-12-22 10:03" };
const report = { from: "2026-12-22", balanced: true,
  clin: [{ id: "all", n: 62 }, { id: "10100", n: -2 }, { id: "20100", n: -1 }],
  wait: [1,2,3,4,0], er: [["3", 9, "private"]], ward: { used: -2, rows: [["private", 30, 50]] },
  hn: "private", details: ["private"] };
test("emit only fixed totals and suppress protected values", () => {
  assert.deepEqual(overview(report, status, true), { at: status.fetchedAt, demo: true, rounded: false, state: "ready",
    visits: [62,null,null], wait: [null,null,null,null,0], levels: [null,9,null,null,null], beds: null });
});
test("no figures on failed refresh, unbalanced report or day change", () => {
  for (const patch of [{stopped:true}, {error:"private"}, {now:"2026-12-23 00:00"}])
    assert.deepEqual(overview(report, {...status,...patch}, false), {demo:false,state:"paused",at:status.fetchedAt});
  assert.equal(overview({...report,balanced:false}, status, false).state,"paused");
  assert.equal(overview(null, status, false).state,"waiting");
  assert.equal(overview(report, {...status,stale:true}, false).state,"stale");
  assert.equal(overview({...report,missing:["lab"]}, status, false).state,"partial");
  assert.equal(overview({...report,balanced:null,missing:["appt"]}, status, false).state,"partial");
});
test("certificate mode cannot fall back to an IP or untrusted header", () => {
  const pin = "a".repeat(64);
  assert.throws(() => overviewAccess({...config, DASHBOARD_CLIENT_SHA256: pin}));
  assert.throws(() => overviewAccess({DASHBOARD_GATEWAY_KEY:key, DASHBOARD_CLIENT_SHA256:"invalid"}));
  const ok = overviewAccess({DASHBOARD_GATEWAY_KEY:key, DASHBOARD_CLIENT_SHA256:pin});
  assert.equal(ok(headers), false);
  assert.equal(ok({...headers, "x-nyflow-client":pin}), false);
});
