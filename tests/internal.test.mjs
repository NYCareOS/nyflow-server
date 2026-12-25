import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { bedsOf, createInternalServer, goodInternalKey } from "../nyflow-insight/app/internal.mjs";

const KEY = "synthetic_internal_key_0123456789abcdef";
const raw = (used, rows = [["A", 40, 40, 1, 1], ["B", 33, 40, 1, 1], ["C", 2, null, 0, 0]]) => ({ ward: { used, rows } });

test("reads the count before rounding, and nothing when it is missing or hidden", () => {
  assert.deepEqual(bedsOf(raw(73), "2026-12-22 10:59"), { fetchedAt: "2026-12-22 10:59", used: 73, open: 80 });
  for (const bad of [raw(-1), raw(-2), raw(null), raw(73.5), raw(5, [["C", 5, null, 0, 0]]), {}, null]) assert.equal(bedsOf(bad, "x"), null);
  assert.equal(bedsOf(raw(73), null), null);
});

test("weak keys are refused", () => {
  for (const k of ["", undefined, "short", "x".repeat(31), "a b".repeat(20)]) {
    assert.equal(goodInternalKey(k), false);
    assert.throws(() => createInternalServer(k, () => null), /BAD_INTERNAL_KEY/);
  }
});

test("only GET /beds with the internal key gets an answer", async t => {
  let beds = null;
  const server = createInternalServer(KEY, () => beds).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const ask = (path, auth, method = "GET") => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: auth ? { authorization: auth } : {} });
  const viewer = "Basic " + Buffer.from("nyflow:viewer-password").toString("base64");
  for (const auth of [null, viewer, "Bearer wrong", `Basic ${KEY}`, KEY]) assert.equal((await ask("/beds", auth)).status, 401);
  assert.equal((await ask("/beds", `Bearer ${KEY}`)).status, 503);
  beds = { fetchedAt: "2026-12-22 10:59", used: 73, open: 80 };
  const ok = await ask("/beds", `Bearer ${KEY}`);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ok.json(), beds);
  assert.equal((await ask("/beds", `Bearer ${KEY}`, "POST")).status, 404);
  for (const path of ["/", "/health", "/api/data", "/beds?x=1"]) assert.equal((await ask(path, `Bearer ${KEY}`)).status, 404);
});
