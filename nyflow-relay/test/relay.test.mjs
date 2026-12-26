import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRelay, readConfig, refToEnvSuffix, findForbiddenPattern, validateFlexCard, watchSilentCard } from "../relay.mjs";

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

  it("reads the result MOPH really sends in the body, not only the manual's message_code", async () => {
    const cases = [
      [{ status: 200, message: "OK" }, 200],
      [{ status: "200" }, 200],
      [{ status: 401, message: "Unauthorized" }, 422], // คำตอบจริงเมื่อรหัสผิด HTTP เป็น 200
      [{ message_code: 200, status: 401 }, 422],
      [{ message_code: 401, status: 200 }, 422],
      [{ status: 429 }, 429],
      [{ status: 503 }, 502],
      [{ status: 500 }, 409],
      [{ status: "success" }, 409],
      [{ message_code: 200, status: "error" }, 409],
      [{ message: "OK" }, 409],
      [["x"], 409],
    ];
    let body;
    const server = createRelay(
      readConfig({
        RELAY_TOKEN: TOKEN,
        RELAY_DRY_RUN: "false",
        MOPH_CLIENT_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-client",
        MOPH_SECRET_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-secret",
        RELAY_STATE_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "relay-")), "state.json"),
      }),
      { fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }) },
    );
    const port = await listen(server);
    const lines = [];
    const original = process.stdout.write;
    process.stdout.write = function (chunk, ...rest) {
      if (String(chunk).startsWith('{"ts"')) return lines.push(String(chunk)) > 0;
      return original.call(this, chunk, ...rest);
    };
    try {
      for (const [answer, want] of cases) {
        body = answer;
        assert.equal((await post(port, msg())).status, want, JSON.stringify(answer));
      }
      // รหัสผิดคือยังไม่ได้ส่ง แก้รหัสแล้วส่งข้อความเดิมได้
      const m = msg();
      body = { status: 401, message: "Unauthorized" };
      assert.equal((await post(port, m)).status, 422);
      body = { status: 200 };
      assert.equal((await post(port, m)).status, 200);
      // log บอกชื่อช่องที่ไม่รู้จัก แต่ไม่มีค่า รหัส หรือข้อความ
      body = { result: "private-value", "fake-secret": 1 };
      assert.equal((await post(port, msg())).status, 409);
    } finally {
      process.stdout.write = original;
      server.close();
    }
    const logged = lines.join("\n");
    assert.match(logged, /result,\?/);
    assert.doesNotMatch(logged, /private-value|fake-client|fake-secret|ห้องยามีผู้รอ/);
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

  it("validates and sends structured Flex cards, falls back to plain text on MOPH reject, and blocks PHI in Flex", async () => {
    const sampleFlex = {
      type: "flex",
      altText: "◆ เตียงใกล้เต็ม · หอผู้ป่วยใน (IPD) · ว่างราว 10 / 90 เตียง",
      contents: {
        type: "bubble",
        header: {
          type: "box",
          layout: "vertical",
          backgroundColor: "#FEF3C7",
          contents: [{ type: "text", text: "◆ เฝ้าระวัง · เตียงใกล้เต็ม", color: "#78350F", size: "sm", weight: "bold", wrap: true }],
        },
        body: {
          type: "box",
          layout: "vertical",
          spacing: "sm",
          contents: [{ type: "text", text: "ว่างราว 10 / 90 เตียง", size: "lg", weight: "bold", color: "#0F172A", wrap: true }],
        },
      },
    };
    moph.state.status = 200;
    moph.state.body = { message_code: 200 };
    const rOk = await post(livePort, msg({ flex: sampleFlex }));
    assert.equal(rOk.status, 200);
    assert.equal(moph.state.calls.at(-1).body.messages[0].type, "flex");

    // MOPH rejects Flex card -> automatic fallback to plain text
    const beforeCalls = moph.state.calls.length;
    const origBody = moph.state.body;
    const mFallback = msg({ flex: sampleFlex });
    // Use isolated relay with custom fetchImpl to reject flex then accept text
    const typesSent = [];
    const fallbackRelay = createRelay(
      readConfig({
        RELAY_TOKEN: TOKEN,
        RELAY_DRY_RUN: "false",
        RELAY_ALLOW_LOCAL_MOPH: "true",
        MOPH_NOTIFY_URL: `http://127.0.0.1:${mophPort}/api/notify/send`,
        MOPH_CLIENT_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-client",
        MOPH_SECRET_KEY_SANDBOX_HOSPITAL_BRIEF: "fake-secret",
      }),
      {
        fetchImpl: async (_u, init) => {
          const sentMsg = JSON.parse(init.body).messages[0];
          typesSent.push(sentMsg.type);
          return Response.json({ message_code: sentMsg.type === "flex" ? 400 : 200 });
        },
      },
    );
    const fbPort = await listen(fallbackRelay);
    try {
      const rFb = await post(fbPort, mFallback);
      assert.equal(rFb.status, 200);
      assert.deepEqual(typesSent, ["flex", "text"]);
    } finally {
      fallbackRelay.close();
      moph.state.body = origBody;
    }
    assert.equal(moph.state.calls.length, beforeCalls);

    // PHI inside Flex card is blocked before MOPH
    const phiFlex = {
      ...sampleFlex,
      contents: {
        ...sampleFlex.contents,
        body: { type: "box", layout: "vertical", contents: [{ type: "text", text: "HN 0012345 รอนาน", wrap: true }] },
      },
    };
    const rPhi = await post(livePort, msg({ flex: phiFlex }));
    assert.equal(rPhi.status, 422);
    assert.match(rPhi.json.error, /forbidden_pattern:HN/);

    // Unknown Flex node type is rejected
    const badFlex = { ...sampleFlex, contents: { type: "bubble", body: { type: "box", layout: "vertical", contents: [{ type: "image", url: "https://x" }] } } };
    const rBad = await post(livePort, msg({ flex: badFlex }));
    assert.equal(rBad.status, 422);
    assert.equal(rBad.json.error, "bad_flex_card");
    assert.equal(validateFlexCard(watchSilentCard("11:00")).ok, true);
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
    const msgs = [];
    const texts = [];
    const server = createRelay(readConfig(e), {
      now: () => t.now,
      fetchImpl: async (u, i) => {
        const m = JSON.parse(i.body).messages[0];
        const r = await moph(m);
        msgs.push(m);
        texts.push(m.type === "flex" ? m.altText : m.text);
        return r;
      },
    });
    const port = await listen(server);
    const beat = (token = TOKEN) => fetch(`http://127.0.0.1:${port}/heartbeat`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    return { server, msgs, texts, beat, tick: (min) => { t.now = T0 + min * 60_000; return server.watchTick(); } };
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
    assert.equal(r.msgs[0].type, "flex", "silent watchdog sends structured P2 Flex card");
    assert.match(r.texts[0], /หยุดทำงาน[\s\S]*ตั้งแต่ 11:00 น\./);
    assert.doesNotMatch(JSON.stringify(r.msgs[0]), /ทำต่อ:/);
    await r.beat(); await r.tick(91); await r.tick(92);
    assert.equal(r.texts.length, 2);
    assert.equal(r.msgs[1].type, "text", "recovery watchdog sends plain text only");
    assert.match(r.texts[1], /กลับมาส่งสัญญาณแล้ว/);
    r.server.close();
  });

  it("falls back to plain text if MOPH rejects the watchdog Flex card", async () => {
    const t = { now: T0 };
    const r = await start(env(), t, async (m) => Response.json({ message_code: m.type === "flex" ? 400 : 200 }));
    await r.beat();
    await r.tick(11);
    assert.deepEqual(r.msgs.map((m) => m.type), ["flex", "text"]);
    assert.match(r.msgs[1].text, /ไม่มีสัญญาณจาก Notify ตั้งแต่ 10:00 น\./);
    assert.doesNotMatch(r.msgs[1].text, /ทำต่อ:/);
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
