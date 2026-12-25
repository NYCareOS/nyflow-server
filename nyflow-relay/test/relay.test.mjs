import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRelay, readConfig, refToEnvSuffix, findForbiddenPattern } from "../relay.mjs";

const TOKEN = "test-token-0123456789abcdef";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

// MOPH ปลอมบนเครื่องตัวเอง ใช้ดูว่า relay ส่งอะไรออกไป
function fakeMoph() {
  const state = { calls: [], status: 200, body: { message_code: 200 }, delayMs: 0, headers: {} };
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      state.calls.push({ headers: req.headers, body: JSON.parse(data) });
      setTimeout(() => {
        res.writeHead(state.status, { "content-type": "application/json", ...state.headers });
        res.end(JSON.stringify(state.body));
      }, state.delayMs);
    });
  });
  return { server, state };
}

async function post(port, body, token = TOKEN) {
  const res = await fetch(`http://127.0.0.1:${port}/send`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: await res.json() };
}

let keyN = 0;
const msg = (over = {}) => ({
  idempotency_key: `idem-test-${++keyN}`,
  destination_ref: "sandbox:hospital-brief",
  severity: "WARNING",
  text: "[NYFlow ทดสอบ] ห้องยามีผู้รอ 25 คน รอเกิน 40 นาที",
  ...over,
});

describe("config", () => {
  it("refuses short tokens and non-MOPH hosts", () => {
    assert.throws(() => readConfig({ RELAY_TOKEN: "short" }), /24/);
    assert.throws(() => readConfig({ RELAY_TOKEN: TOKEN, MOPH_NOTIFY_URL: "https://evil.example.com/x" }), /moph/);
    assert.throws(() => readConfig({ RELAY_TOKEN: TOKEN, MOPH_NOTIFY_URL: "http://morpromt2f.moph.go.th/x" }), /moph/);
    assert.throws(() => readConfig({ RELAY_TOKEN: TOKEN, MOPH_NOTIFY_URL: "https://moph.go.th.evil.com/x" }), /moph/);
    assert.equal(readConfig({ RELAY_TOKEN: TOKEN }).dryRun, true, "dry run is the default");
  });
  it("maps route refs to env names and catches patient identifiers", () => {
    assert.equal(refToEnvSuffix("sandbox:hospital-brief"), "SANDBOX_HOSPITAL_BRIEF");
    assert.equal(findForbiddenPattern("HN 1234567 รอนาน"), "HN");
    assert.equal(findForbiddenPattern("บัตร 1234567890123"), "THAI_CID");
    assert.equal(findForbiddenPattern("ห้องยามีผู้รอ 25 คน"), null);
  });
});

describe("relay", () => {
  const moph = fakeMoph();
  let mophPort;
  let livePort;
  let dryPort;
  let live;
  let dry;
  let stateFile;

  before(async () => {
    mophPort = await listen(moph.server);
    stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "relay-")), "state.json");
    const base = {
      RELAY_TOKEN: TOKEN,
      MOPH_NOTIFY_URL: `http://127.0.0.1:${mophPort}/api/notify/send`,
      RELAY_ALLOW_LOCAL_MOPH: "true",
      MOPH_TIMEOUT_MS: "300",
      MOPH_CLIENT_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-client",
      MOPH_SECRET_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-secret",
    };
    live = createRelay(readConfig({ ...base, RELAY_DRY_RUN: "false", RELAY_STATE_FILE: stateFile }));
    dry = createRelay(readConfig({ ...base }));
    livePort = await listen(live);
    dryPort = await listen(dry);
  });
  after(() => {
    moph.server.close();
    live.close();
    dry.close();
  });

  it("health shows mode and route names, never key values", async () => {
    const res = await fetch(`http://127.0.0.1:${livePort}/health`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /"mode":"live"/);
    assert.match(text, /SANDBOX_HOSPITAL_BRIEF/);
    assert.doesNotMatch(text, /fake-client|fake-secret/);
  });

  it("rejects a wrong token", async () => {
    const r = await post(livePort, msg(), "wrong-token-xxxxxxxxxxxxxxx");
    assert.equal(r.status, 401);
  });

  it("dry run answers ok without calling MOPH", async () => {
    const before = moph.state.calls.length;
    const r = await post(dryPort, msg());
    assert.equal(r.status, 200);
    assert.equal(r.json.dry_run, true);
    assert.equal(moph.state.calls.length, before);
  });

  it("sends the MOPH format with key headers, and does not resend the same key", async () => {
    moph.state.status = 200;
    moph.state.body = { message_code: 200 };
    const m = msg();
    const r1 = await post(livePort, m);
    assert.equal(r1.status, 200);
    const call = moph.state.calls.at(-1);
    assert.equal(call.headers["client-key"], "fake-client");
    assert.equal(call.headers["secret-key"], "fake-secret");
    assert.deepEqual(call.body, { messages: [{ type: "text", text: m.text }] });
    const n = moph.state.calls.length;
    const r2 = await post(livePort, m);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.duplicate, true);
    assert.equal(r2.json.id, r1.json.id);
    assert.equal(moph.state.calls.length, n, "no second MOPH call");
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(saved[m.idempotency_key].status, "sent");
    assert.doesNotMatch(fs.readFileSync(stateFile, "utf8"), /ห้องยา/, "state file holds no message text");
  });

  it("blocks patient identifiers before MOPH", async () => {
    const n = moph.state.calls.length;
    const r = await post(livePort, msg({ text: "ผู้ป่วย HN 0012345 รอนาน" }));
    assert.equal(r.status, 422);
    assert.match(r.json.error, /HN/);
    assert.equal(moph.state.calls.length, n);
  });

  it("refuses routes without keys", async () => {
    const r = await post(livePort, msg({ destination_ref: "sandbox:ipd-ops" }));
    assert.equal(r.status, 422);
    assert.equal(r.json.error, "route_has_no_moph_keys");
  });

  it("maps MOPH answers to statuses NYFlow Notify understands", async () => {
    moph.state.status = 200;
    moph.state.body = { message_code: 401, message: "bad key" };
    assert.equal((await post(livePort, msg())).status, 422, "message_code != 200 is rejected");

    moph.state.status = 429;
    moph.state.headers = { "retry-after": "30" };
    const r429 = await post(livePort, msg());
    assert.equal(r429.status, 429);
    assert.equal(r429.headers.get("retry-after"), "30");
    moph.state.headers = {};

    moph.state.status = 503;
    moph.state.body = {};
    const k = msg();
    assert.equal((await post(livePort, k)).status, 502, "5xx is retryable");
    moph.state.status = 200;
    moph.state.body = { message_code: 200 };
    assert.equal((await post(livePort, k)).status, 200, "a retry after 5xx can still send");
  });

  it("does not resend after a MOPH timeout", async () => {
    moph.state.delayMs = 600;
    const m = msg();
    const r1 = await post(livePort, m);
    assert.equal(r1.status, 409);
    assert.equal(r1.json.error, "moph_timeout_unknown");
    moph.state.delayMs = 0;
    const n = moph.state.calls.length;
    const r2 = await post(livePort, m);
    assert.equal(r2.status, 409);
    assert.equal(moph.state.calls.length, n);
  });

  it("never calls an unverified MOPH answer delivered, and never resends it", async () => {
    for (const [status, body] of [[200, {}], [200, { ok: true }], [500, {}], [502, {}], [504, {}]]) {
      moph.state.status = status;
      moph.state.body = body;
      const m = msg();
      assert.equal((await post(livePort, m)).status, 409, `${status} ${JSON.stringify(body)}`);
      const n = moph.state.calls.length;
      moph.state.status = 200;
      moph.state.body = { message_code: 200 };
      assert.equal((await post(livePort, m)).status, 409);
      assert.equal(moph.state.calls.length, n);
    }
  });

  it("refuses the same key with different text or destination", async () => {
    const m = msg();
    assert.equal((await post(livePort, m)).status, 200);
    const n = moph.state.calls.length;
    const r = await post(livePort, { ...m, text: "ข้อความอื่น" });
    assert.equal(r.status, 422);
    assert.equal(r.json.error, "idempotency_key_reused");
    assert.equal(moph.state.calls.length, n);
  });

  it("rejects long text and bad refs", async () => {
    assert.equal((await post(livePort, msg({ text: "ก".repeat(2000) }))).status, 422);
    assert.equal((await post(livePort, msg({ destination_ref: "../etc" }))).status, 422);
  });
});

describe("durability", () => {
  const env = (extra) => ({
    RELAY_TOKEN: TOKEN,
    RELAY_ALLOW_LOCAL_MOPH: "true",
    RELAY_DRY_RUN: "false",
    MOPH_NOTIFY_URL: "http://127.0.0.1:9/x",
    MOPH_CLIENT_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-client",
    MOPH_SECRET_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-secret",
    ...extra,
  });
  const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "relay-")), "state.json");
  const lost = (code) => async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
  };
  const ok = async () => new Response(JSON.stringify({ message_code: 200 }), { status: 200 });
  async function withRelay(stateFile, fetchImpl, work) {
    const server = createRelay(readConfig(env({ RELAY_STATE_FILE: stateFile })), { fetchImpl });
    const port = await listen(server);
    try {
      return await work(port);
    } finally {
      server.close();
    }
  }

  it("writes pending before sending; after a crash mid-send the message is unknown, not resent", async () => {
    const f = file();
    const m = msg();
    let onDisk;
    await withRelay(f, async () => { onDisk = fs.readFileSync(f, "utf8"); return ok(); }, (p) => post(p, m));
    assert.equal(JSON.parse(onDisk)[m.idempotency_key].status, "pending");
    fs.writeFileSync(f, onDisk);
    let calls = 0;
    const r = await withRelay(f, async () => { calls++; return ok(); }, (p) => post(p, m));
    assert.equal(r.status, 409);
    assert.equal(calls, 0);
  });

  it("retries only when the connection was never made", async () => {
    const f = file();
    const m = msg();
    assert.equal((await withRelay(f, lost("ECONNREFUSED"), (p) => post(p, m))).status, 502);
    assert.equal((await withRelay(f, ok, (p) => post(p, m))).status, 200);
    const k = msg();
    assert.equal((await withRelay(f, lost("ECONNRESET"), (p) => post(p, k))).status, 409);
  });

  it("does not send when the state cannot be saved, and refuses a damaged state file", async () => {
    let calls = 0;
    const r = await withRelay(path.join(path.dirname(file()), "no-such-dir", "s.json"), async () => { calls++; return ok(); }, (p) => post(p, msg()));
    assert.equal(r.status, 503);
    assert.equal(calls, 0);
    const f = file();
    fs.writeFileSync(f, "{broken");
    assert.throws(() => createRelay(readConfig(env({ RELAY_STATE_FILE: f }))), /ไฟล์สถานะเสีย/);
    assert.equal(fs.readFileSync(f, "utf8"), "{broken");
  });

  it("refuses test and production groups sharing the same keys", () => {
    assert.throws(() => readConfig(env({ MOPH_CLIENT_KEY_PROD_BRIEF: "fake-client", MOPH_SECRET_KEY_PROD_BRIEF: "other" })), /SANDBOX/);
  });
});

describe("watching Notify", () => {
  const env = (extra) => ({
    RELAY_TOKEN: TOKEN, RELAY_ALLOW_LOCAL_MOPH: "true", RELAY_DRY_RUN: "false", MOPH_NOTIFY_URL: "http://127.0.0.1:9/x", RELAY_WATCH_REF: "sandbox:it-ops",
    MOPH_CLIENT_KEY_SANDBOX_IT_OPS: "c", MOPH_SECRET_KEY_SANDBOX_IT_OPS: "s", RELAY_STATE_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "relay-")), "state.json"), ...extra,
  });
  const T0 = Date.parse("2026-12-21T03:00:00Z"); // 10:00
  async function start(e, t, moph = async () => new Response(JSON.stringify({ message_code: 200 }))) {
    const texts = [];
    const server = createRelay(readConfig(e), { now: () => t.now, fetchImpl: async (u, i) => { const r = await moph(); texts.push(JSON.parse(i.body).messages[0].text); return r; } });
    const port = await listen(server);
    const beat = (token = TOKEN) => fetch(`http://127.0.0.1:${port}/heartbeat`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    return { server, texts, beat, tick: (min) => { t.now = T0 + min * 60_000; return server.watchTick(); } };
  }

  it("refuses settings that would only look like watching", () => {
    for (const v of ["0", "2", "-5", "abc", "99999"]) assert.throws(() => readConfig(env({ RELAY_WATCH_SILENT_MIN: v })), /RELAY_WATCH_SILENT_MIN/, v);
    assert.throws(() => readConfig(env({ RELAY_WATCH_REF: "sandbox:other" })), /RELAY_WATCH_REF/);
    assert.equal(readConfig(env({ RELAY_WATCH_REF: "sandbox:other", RELAY_DRY_RUN: "true" })).watchRef, "sandbox:other");
    assert.equal(readConfig(env()).watchSilentMs, 600_000);
  });

  it("tells once after ten silent minutes, and once when the signal returns", async () => {
    const t = { now: T0 }, r = await start(env(), t);
    await r.tick(60);
    assert.equal(r.texts.length, 0, "never heard from Notify: nothing to miss");
    assert.equal((await r.beat("wrong-token-0123456789abcdef")).status, 401);
    assert.deepEqual(await (await r.beat()).json(), { ok: true, watching: true, dry_run: false });
    await r.tick(70);
    assert.equal(r.texts.length, 0);
    await r.tick(71); await r.tick(90);
    assert.equal(r.texts.length, 1);
    assert.match(r.texts[0], /หยุดทำงาน[\s\S]*ตั้งแต่ 11:00 น\./);
    await r.beat(); await r.tick(91); await r.tick(92);
    assert.equal(r.texts.length, 2);
    assert.match(r.texts[1], /กลับมาส่งสัญญาณแล้ว/);
    r.server.close();
  });

  it("remembers across a restart, and tries again when the message surely did not leave", async () => {
    const e = env(), t = { now: T0 };
    const a = await start(e, t); await a.beat(); a.server.close();
    t.now = T0 + 5 * 60_000;
    let down = true;
    const b = await start(e, t, async () => { if (down) throw Object.assign(new TypeError("x"), { cause: { code: "ENOTFOUND" } }); return new Response(JSON.stringify({ message_code: 200 })); });
    await b.tick(14); assert.equal(b.texts.length, 0, "ten minutes count from the restart");
    await b.tick(16); assert.equal(b.texts.length, 0);
    down = false; await b.tick(17); assert.equal(b.texts.length, 1);
    b.server.close();
    const c = await start(e, t); await c.tick(40); assert.equal(c.texts.length, 0, "already told before this restart");
    c.server.close();
  });

  it("an alarm noted in dry run does not silence the live one", async () => {
    const e = env(), t = { now: T0 };
    const a = await start({ ...e, RELAY_DRY_RUN: "true" }, t); await a.beat(); await a.tick(11); assert.equal(a.texts.length, 0); a.server.close();
    const b = await start(e, t); await b.tick(22); assert.equal(b.texts.length, 1); b.server.close();
  });

  it("does nothing when watching is not set up", async () => {
    const t = { now: T0 }, r = await start(env({ RELAY_WATCH_REF: "" }), t);
    assert.equal((await (await r.beat()).json()).watching, false);
    await r.tick(60); assert.equal(r.texts.length, 0); r.server.close();
  });
});
