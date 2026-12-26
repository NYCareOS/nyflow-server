// ใช้ข้อมูลสมมติ LINE ปลอม และ MOPH ปลอม ไม่มีอะไรออกนอกเครื่อง
import { it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { handle } from "../src/worker.js";
import { ackCard, approveLink, callAckSite, createRelay, enrollLink, inviteLink, readConfig } from "../../nyflow-relay/relay.mjs";

const ORIGIN = "https://ack.example.test";
const ACK = { origin: ORIGIN, liffId: "1234567890-AbCdEfGh", secret: "test-secret-0123456789-0123456789-abc" };
const T0 = Date.parse("2027-01-05T03:00:00Z");
const MIN = 60_000;
const INCIDENT = "11111111-1111-4111-8111-111111111111";
const NAN = `U${"a".repeat(32)}`;
const BOY = `U${"b".repeat(32)}`;
let env, now, lineCalls, lineAnswer;

function d1() {
  const db = new DatabaseSync(":memory:");
  for (const f of ["0001_init", "0002_requests", "0003_changed_by"]) db.exec(fs.readFileSync(new URL(`../migrations/${f}.sql`, import.meta.url), "utf8"));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return {
    raw: db,
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      db.exec("BEGIN");
      try {
        for (const s of list) await s.run();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

const idToken = (sub) => `h.${Buffer.from(sub).toString("base64url")}.s`;
const fakeLine = async (url, init) => {
  lineCalls++;
  assert.equal(url, "https://api.line.me/oauth2/v2.1/verify");
  if (lineAnswer) return lineAnswer;
  return Response.json({ iss: "https://access.line.me", aud: init.body.get("client_id"), sub: Buffer.from(init.body.get("id_token").split(".")[1], "base64url").toString(), exp: now / 1000 + 600 });
};
const site = (url, init) => handle(new Request(url, init), env, { fetcher: fakeLine, now });
async function api(path, token, sub, headers = {}, extra = {}) {
  const res = await site(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify({ ...extra, token, idToken: idToken(sub) }) });
  return { status: res.status, ...(await res.json()) };
}
const param = (link, name) => new URL(link).searchParams.get(name);
const invite = (name, ...scopes) => param(inviteLink(ACK, name, scopes, now), "join");
const button = (over = {}) => {
  const card = ackCard(ACK, { incident_id: INCIDENT, event_type: "OPENED", ack_scope: "IPD", ...over }, "เตียงใกล้เต็ม", now);
  return card && param(card.contents.footer.contents[0].action.uri, "t");
};
const relayCall = (method, path, body, ack = ACK) => callAckSite({ ack, mophTimeoutMs: 1000 }, method, path, body, site);

beforeEach(() => {
  env = { DB: d1(), LIFF_ID: ACK.liffId, LINE_LOGIN_CHANNEL_ID: "1234567890", ACK_SECRET: ACK.secret };
  now = T0;
  lineCalls = 0;
  lineAnswer = null;
});

it("press, collect, confirm", async () => {
  assert.equal((await api("/api/join", invite("แนน สมมติ", "IPD"), NAN)).name, "แนน สมมติ");
  const t = button();
  now += MIN;
  assert.equal((await api("/api/event", t, NAN)).mine, undefined, "opening the page is not a press");
  assert.equal((await api("/api/ack", t, NAN)).mine.result, "waiting");
  const { acks } = await relayCall("GET", "/relay/acks");
  assert.deepEqual(acks.map((a) => [a.incident_id, a.scope, a.name, a.pressed_at]), [[INCIDENT, "IPD", "แนน สมมติ", now]]);
  await relayCall("POST", "/relay/done", { results: [{ incident_id: INCIDENT, person_id: acks[0].person_id, pressed_at: acks[0].pressed_at, result: "ok" }] });
  assert.equal((await relayCall("GET", "/relay/acks")).acks.length, 0);
  assert.equal((await api("/api/event", t, NAN)).mine.result, "ok");
});

it("a second press on the same message changes nothing; a later reminder can be pressed again", async () => {
  await api("/api/join", invite("แนน สมมติ", "IPD"), NAN);
  const t = button();
  await api("/api/ack", t, NAN);
  now += 5 * MIN;
  await api("/api/ack", t, NAN);
  assert.equal((await relayCall("GET", "/relay/acks")).acks[0].pressed_at, T0);
  now += 15 * MIN;
  const reminder = button({ event_type: "REMINDER" });
  assert.equal((await api("/api/event", reminder, NAN)).mine, undefined);
  assert.equal((await api("/api/ack", reminder, NAN)).mine.at, now);
  // คำตอบของการกดครั้งเก่าต้องไม่ปิดการกดครั้งใหม่
  const { acks } = await relayCall("GET", "/relay/acks");
  await relayCall("POST", "/relay/done", { results: [{ incident_id: INCIDENT, person_id: acks[0].person_id, pressed_at: T0, result: "ok" }] });
  assert.equal((await relayCall("GET", "/relay/acks")).acks.length, 1);
});

it("only registered people of the right unit can press, and others do not see who did", async () => {
  await api("/api/join", invite("แนน สมมติ", "IPD"), NAN);
  await api("/api/join", invite("บอย สมมติ", "INFRA"), BOY);
  const t = button();
  await api("/api/ack", t, NAN);
  assert.equal((await api("/api/ack", t, BOY)).error, "not_your_unit");
  const view = await api("/api/event", t, BOY);
  assert.equal(view.allowed, false);
  assert.equal(view.first, undefined);
  assert.equal((await api("/api/ack", t, `U${"c".repeat(32)}`)).error, "not_registered");
  assert.equal((await relayCall("GET", "/relay/acks")).acks.length, 1);
});

it("an invitation works for one LINE account, once, for seven days; a new one replaces the old", async () => {
  const first = invite("แนน สมมติ", "IPD");
  await api("/api/join", first, NAN);
  assert.equal((await api("/api/join", first, NAN)).status, 200, "same person tapping twice");
  assert.equal((await api("/api/join", first, BOY)).error, "invite_used");
  await api("/api/join", invite("แนน สมมติ", "INFRA"), NAN);
  const { people } = await relayCall("GET", "/relay/people");
  assert.deepEqual(people.map((p) => p.scopes), ["INFRA"]);
  assert.equal((await api("/api/join", first, NAN)).error, "invite_used", "an old invitation cannot bring the old unit back");
  assert.equal((await relayCall("POST", "/relay/revoke", { id: people[0].id })).revoked, 1);
  assert.equal((await api("/api/ack", button({ ack_scope: "INFRA" }), NAN)).error, "not_registered");
  const late = invite("บอย สมมติ", "IPD");
  now += 8 * 86_400_000;
  assert.equal((await api("/api/join", late, BOY)).error, "link_expired");
});

it("forged, swapped or expired links stop before LINE and the database", async () => {
  const t = button();
  const [body, sig] = t.split(".");
  const other = Buffer.from(JSON.stringify({ i: INCIDENT, s: "INFRA", iat: now, exp: now + MIN })).toString("base64url");
  for (const bad of [`${other}.${sig}`, `${body}.${"A".repeat(43)}`, invite("แนน สมมติ", "IPD"), "x", null]) assert.equal((await api("/api/ack", bad, NAN)).error, "bad_link");
  assert.equal((await api("/api/join", t, NAN)).error, "bad_link");
  now += 25 * 60 * MIN;
  assert.equal((await api("/api/ack", t, NAN)).error, "link_expired");
  assert.equal(lineCalls, 0);
});

it("trusts only LINE's own answer, for our channel, not yet expired", async () => {
  const t = button();
  const good = { iss: "https://access.line.me", aud: "1234567890", sub: NAN, exp: now / 1000 + 60 };
  for (const wrong of [{ aud: "999" }, { iss: "https://evil.test" }, { exp: now / 1000 - 1 }, { sub: "x" }]) {
    lineAnswer = Response.json({ ...good, ...wrong });
    assert.equal((await api("/api/ack", t, NAN)).error, "login_again");
  }
  lineAnswer = Response.json({ error: "invalid_request" }, { status: 400 });
  assert.equal((await api("/api/ack", t, NAN)).error, "login_again");
  lineAnswer = new Response("down", { status: 500 });
  assert.equal((await api("/api/ack", t, NAN)).error, "line_unavailable");
  assert.equal((await api("/api/ack", t, NAN, { origin: "https://evil.test" })).error, "forbidden");
});

it("the collecting side needs the relay's key, and no key or LINE id is stored", async () => {
  await assert.rejects(relayCall("GET", "/relay/acks", null, { ...ACK, secret: "another-secret-0123456789-0123456789" }), { detail: "ack_site_401" });
  assert.equal((await site(`${ORIGIN}/relay/people`)).status, 401);
  await api("/api/join", invite("แนน สมมติ", "IPD"), NAN);
  const dump = JSON.stringify(env.DB.raw.prepare("SELECT * FROM people").all());
  assert.ok(!dump.includes(NAN) && !dump.includes(ACK.secret));
  assert.equal((await site(`${ORIGIN}/`)).headers.get("x-frame-options"), "DENY");
  env.ACK_SECRET = "";
  assert.equal((await site(`${ORIGIN}/config`)).status, 503);
});

it("the button is only for open alarms of the two agreed units", () => {
  assert.ok(button());
  assert.ok(button({ event_type: "REMINDER", ack_scope: "INFRA" }));
  for (const over of [{ event_type: "RECOVERY" }, { event_type: "MANUAL_RESOLVED" }, { ack_scope: "OPD" }, { ack_scope: undefined }, { incident_id: "test" }]) assert.equal(button(over), null);
  assert.throws(() => inviteLink(ACK, "แนน", ["ER"]), /หน่วย/);
  assert.throws(() => inviteLink(ACK, "HN 1234567", ["IPD"]), /ชื่อ/);
});

it("relay sends the card, falls back to plain text when MOPH refuses it, and hands over presses", async () => {
  const sent = [];
  let refuseCard = false;
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith(ORIGIN)) return site(url, init);
    const m = JSON.parse(init.body).messages[0];
    sent.push(m.type);
    return Response.json({ status: refuseCard && m.type === "flex" ? 400 : 200, message: "x" });
  };
  const token = "relay-token-0123456789abcdef";
  const base = { RELAY_TOKEN: token, RELAY_DRY_RUN: "false", MOPH_CLIENT_KEY_SANDBOX_T: "fake-c", MOPH_SECRET_KEY_SANDBOX_T: "fake-s" };
  assert.throws(() => readConfig({ ...base, ACK_URL: ORIGIN }), /ACK_/);
  assert.throws(() => readConfig({ ...base, ACK_URL: "http://ack.example.test", ACK_LIFF_ID: ACK.liffId, ACK_SECRET: ACK.secret }), /https/);
  const open = async (extra) => {
    const s = createRelay(readConfig({ ...base, ...extra }), { fetchImpl });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const call = async (path, body) => {
      const res = await fetch(`http://127.0.0.1:${s.address().port}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, ...(await res.json()) };
    };
    return { call, close: () => (s.closeAllConnections(), s.close()) };
  };
  const msg = () => ({ idempotency_key: crypto.randomUUID(), destination_ref: "sandbox:t", severity: "WARNING", text: "เตียงใกล้เต็ม", incident_id: INCIDENT, event_type: "OPENED", ack_scope: "IPD" });
  const plain = await open({});
  const withButton = await open({ ACK_URL: ORIGIN, ACK_LIFF_ID: ACK.liffId, ACK_SECRET: ACK.secret });
  try {
    await plain.call("/send", msg());
    assert.deepEqual(sent.splice(0), ["text"]);
    assert.equal((await plain.call("/acks")).enabled, false);
    await withButton.call("/send", msg());
    assert.deepEqual(sent.splice(0), ["flex"]);
    refuseCard = true;
    assert.equal((await withButton.call("/send", msg())).status, 200);
    assert.deepEqual(sent.splice(0), ["flex", "text"]);
    await api("/api/join", invite("แนน สมมติ", "IPD"), NAN);
    await api("/api/ack", button(), NAN);
    const got = await withButton.call("/acks");
    assert.equal(got.acks.length, 1);
    const { incident_id, person_id, pressed_at } = got.acks[0];
    assert.equal((await withButton.call("/acks/done", { results: [{ incident_id, person_id, pressed_at, result: "closed" }] })).status, 200);
    assert.equal((await withButton.call("/acks")).acks.length, 0);
    env.ACK_SECRET = "";
    assert.equal((await withButton.call("/acks")).status, 502, "a broken page must be visible");
    assert.equal((await withButton.call("/send", msg())).status, 200, "and must not stop alarms");
  } finally {
    plain.close();
    withButton.close();
  }
});

const CAT = `U${"c".repeat(32)}`;
const qr = (scope = "IPD") => param(enrollLink(ACK, scope, now), "enroll");
const desk = () => param(approveLink(ACK, now), "approve");
const ask = (sub, name, scope) => api("/api/enroll", qr(scope), sub, {}, { name });
const list = (sub = NAN) => api("/api/requests", desk(), sub);
const decide = (id, ok, sub = NAN) => api("/api/decide", desk(), sub, {}, { id, ok });
async function withApprover() {
  await api("/api/join", invite("แนน สมมติ", "IPD", "INFRA"), NAN);
  const { people } = await relayCall("GET", "/relay/people");
  assert.equal((await relayCall("POST", "/relay/approver", { id: people[0].id, on: true })).changed, 1);
  return people[0].id;
}

it("QR sign-up waits for approval, then works", async () => {
  const boss = await withApprover();
  assert.equal((await api("/api/enroll/status", qr(), BOY)).state, "new");
  assert.equal((await list()).requests.length, 0, "opening the QR stores nothing");
  const asked = await ask(BOY, "  บอย   สมมติ ");
  assert.equal(asked.state, "waiting");
  assert.equal((await api("/api/ack", button(), BOY)).error, "not_registered", "waiting is not registered");
  const { requests } = await list();
  assert.deepEqual(requests.map((r) => [r.name, r.unit, r.code, r.has]), [["บอย สมมติ", "หอผู้ป่วยใน (IPD)", asked.code, []]]);
  assert.match(asked.code, /^\d{4}$/);
  assert.equal((await decide(requests[0].id, true)).requests.length, 0);
  assert.equal((await decide(requests[0].id, true)).status, 200, "approving twice changes nothing");
  assert.equal((await api("/api/enroll/status", qr(), BOY)).state, "registered");
  assert.equal((await api("/api/ack", button(), BOY)).mine.result, "waiting");
  assert.equal((await api("/api/ack", button({ ack_scope: "INFRA" }), BOY)).error, "not_your_unit");
  const boy = (await relayCall("GET", "/relay/people")).people.find((p) => p.name === "บอย สมมติ");
  assert.deepEqual([boy.approver, boy.approved_by], [0, boss]);
});

it("only an approver sees or decides; the link alone gives nothing", async () => {
  await withApprover();
  await api("/api/join", invite("บอย สมมติ", "IPD"), BOY);
  await ask(CAT, "แคท สมมติ");
  const [{ id }] = (await list()).requests;
  for (const sub of [BOY, CAT]) {
    assert.equal((await list(sub)).error, "not_approver");
    assert.equal((await decide(id, true, sub)).error, "not_approver");
  }
  assert.equal((await api("/api/requests", qr(), NAN)).error, "bad_link");
  assert.equal((await api("/api/enroll", desk(), CAT, {}, { name: "แคท" })).error, "bad_link");
  assert.equal((await api("/api/ack", button(), CAT)).error, "not_registered");
  const { people } = await relayCall("GET", "/relay/people");
  await relayCall("POST", "/relay/approver", { id: people.find((p) => p.approver).id, on: false });
  assert.equal((await decide(id, true)).error, "not_approver", "removed approver");
});

it("an approver can only approve what was on screen; refusal can be asked again", async () => {
  await withApprover();
  await ask(BOY, "บอย สมมติ");
  const [{ id: seen }] = (await list()).requests;
  await ask(BOY, "ชื่ออื่น สมมติ");
  const { requests } = await decide(seen, true);
  assert.deepEqual(requests.map((r) => r.name), ["ชื่ออื่น สมมติ"], "changed request stays waiting");
  await decide(requests[0].id, false);
  assert.equal((await api("/api/enroll/status", qr(), BOY)).state, "refused");
  await decide(requests[0].id, true);
  assert.equal((await api("/api/ack", button(), BOY)).error, "not_registered", "a refused request cannot be approved late");
  assert.equal((await ask(BOY, "บอย สมมติ")).state, "waiting");
});

it("a registered person can add a unit without losing the first, the name or approver rights", async () => {
  await api("/api/join", invite("แนน สมมติ", "IPD"), NAN);
  const [{ id }] = (await relayCall("GET", "/relay/people")).people;
  await relayCall("POST", "/relay/approver", { id, on: true });
  assert.equal((await ask(NAN, "x", "IPD")).state, "registered");
  assert.equal((await ask(NAN, "ชื่อปลอม", "INFRA")).name, "แนน สมมติ");
  const { requests } = await list();
  assert.deepEqual(requests[0].has, ["หอผู้ป่วยใน (IPD)"]);
  await decide(requests[0].id, true);
  const { people } = await relayCall("GET", "/relay/people");
  assert.deepEqual(people.map((p) => [p.id, p.name, p.scopes, p.approver]), [[id, "แนน สมมติ", "IPD,INFRA", 1]]);
});

it("names are checked, waiting requests are capped, QR codes expire", async () => {
  await withApprover();
  for (const bad of ["", "a", "ก".repeat(61), "<b>แนน", "HN 1234567", null, { a: 1 }]) assert.equal((await ask(BOY, bad)).error, "bad_name");
  const put = env.DB.raw.prepare("INSERT INTO requests (id, subject_hash, name, scope, requested_at) VALUES (?, ?, 'x', 'IPD', ?)");
  for (let i = 0; i < 50; i++) put.run(crypto.randomUUID(), `h${i}`, now);
  assert.equal((await ask(BOY, "บอย สมมติ")).error, "too_many_requests");
  const old = qr();
  now += 31 * 86_400_000;
  assert.equal((await api("/api/enroll", old, BOY, {}, { name: "บอย สมมติ" })).error, "link_expired");
  assert.equal((await ask(BOY, "บอย สมมติ")).state, "waiting", "old requests are cleared");
  assert.equal((await list()).requests.length, 1);
  assert.throws(() => enrollLink(ACK, "ER"), /หน่วย/);
});

const manage = (path, extra, sub = NAN) => api(path, desk(), sub, {}, extra);
async function withBoy() {
  const boss = await withApprover();
  await ask(BOY, "บอย สมมติ");
  await decide((await list()).requests[0].id, true);
  const boy = (await manage("/api/people")).people.find((p) => !p.me);
  return { boss, boy };
}

it("an approver sees people and can revoke one; that stops presses, also uncollected ones", async () => {
  const { boss, boy } = await withBoy();
  assert.deepEqual([boy.name, boy.units, boy.approver, boy.by], ["บอย สมมติ", ["หอผู้ป่วยใน (IPD)"], false, "แนน สมมติ"]);
  await api("/api/ack", button(), BOY);
  assert.deepEqual((await manage("/api/revoke", { id: boy.id })).people.map((p) => p.id), [boss]);
  assert.equal((await relayCall("GET", "/relay/acks")).acks.length, 0);
  assert.equal((await api("/api/ack", button(), BOY)).error, "not_registered");
  assert.equal((await manage("/api/revoke", { id: boy.id })).error, "changed", "already gone");
  assert.equal(env.DB.raw.prepare("SELECT changed_by FROM people WHERE id = ?").get(boy.id).changed_by, boss);
  assert.equal((await ask(BOY, "บอย สมมติ")).state, "waiting", "can come back only through approval");
});

it("approver rights can be given and taken, but never one's own, so one approver always remains", async () => {
  const { boss, boy } = await withBoy();
  for (const path of ["/api/people", "/api/revoke", "/api/approver", "/api/qr"]) assert.equal((await manage(path, { id: boss, on: true, scope: "IPD" }, BOY)).error, "not_approver");
  assert.equal((await manage("/api/revoke", { id: boss })).error, "changed");
  assert.equal((await manage("/api/approver", { id: boss, on: false })).error, "changed");
  assert.equal((await manage("/api/approver", { id: boy.id, on: "yes" })).error, "bad_request");
  await manage("/api/approver", { id: boy.id, on: true });
  // ถอนกันเองพร้อมกัน สำเร็จได้คนเดียว
  const both = await Promise.all([manage("/api/approver", { id: boy.id, on: false }), manage("/api/approver", { id: boss, on: false }, BOY)]);
  assert.equal(both.filter((r) => r.status === 200).length, 1);
  assert.equal((await relayCall("GET", "/relay/people")).people.filter((p) => p.approver).length, 1);
});

it("a QR made on the page signs people up like the relay's, for 30 days", async () => {
  await withApprover();
  const q = await manage("/api/qr", { scope: "IPD" });
  assert.equal(q.link, enrollLink(ACK, "IPD", now));
  assert.match(q.image, /^data:image\/gif;base64,/);
  assert.equal((await api("/api/enroll", param(q.link, "enroll"), BOY, {}, { name: "บอย สมมติ" })).state, "waiting");
  for (const scope of ["ER", "constructor", null]) assert.equal((await manage("/api/qr", { scope })).error, "bad_request");
});

it("carries alert severity into the ack page view and stays compatible with older links without severity", async () => {
  await api("/api/join", invite("แนน สมมติ", "IPD", "INFRA"), NAN);
  const critView = await api("/api/event", button({ severity: "CRITICAL", ack_scope: "IPD" }), NAN);
  assert.equal(critView.unit, "หอผู้ป่วยใน (IPD)");
  assert.equal(critView.severity, "CRITICAL");
  const infraView = await api("/api/event", button({ severity: "WARNING", ack_scope: "INFRA" }), NAN);
  assert.equal(infraView.unit, "ระบบ IT");
  assert.equal(infraView.severity, "WARNING");
  const legacyView = await api("/api/event", button({ severity: undefined }), NAN);
  assert.equal(legacyView.severity, undefined);
});

it("uses WCAG AA #047857 ack button and preserves structured P2 Flex card header and body", () => {
  const plainCard = ackCard(ACK, { incident_id: INCIDENT, event_type: "OPENED", ack_scope: "IPD", severity: "WARNING" }, "◆ เตียงใกล้เต็ม", now);
  assert.equal(plainCard.contents.footer.contents[0].color, "#047857");
  assert.equal(plainCard.contents.footer.contents[0].height, "sm");

  const p2Flex = {
    type: "flex",
    altText: "▲ แย่ลงอีก · หอผู้ป่วยใน (IPD) · ว่างราว 5 / 90 เตียง",
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#991B1B",
        contents: [
          { type: "text", text: "▲ แย่ลงอีก · เตียงหนาแน่นขึ้นอีก", color: "#FFFFFF", size: "sm", weight: "bold", wrap: true },
          { type: "text", text: "หอผู้ป่วยใน (IPD) · #11111111", color: "#FEE2E2", size: "xs", wrap: true },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [{ type: "text", text: "ว่างราว 5 / 90 เตียง", size: "lg", weight: "bold", color: "#991B1B", wrap: true }],
      },
    },
  };
  const merged = ackCard(ACK, { incident_id: INCIDENT, event_type: "REMINDER", ack_scope: "IPD", severity: "WARNING", flex: p2Flex }, "fallback text", now);
  assert.equal(merged.altText, p2Flex.altText);
  assert.equal(merged.contents.header.backgroundColor, "#991B1B");
  assert.equal(merged.contents.body.contents[0].text, "ว่างราว 5 / 90 เตียง");
  assert.equal(merged.contents.footer.contents[0].color, "#047857");
  assert.equal(merged.contents.footer.contents[0].action.label, "รับทราบ");
  assert.equal(p2Flex.contents.footer, undefined, "does not mutate input flex");
});
