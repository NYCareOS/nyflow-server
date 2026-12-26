import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createAlertStrip } from "../nyflow-insight/app/alert-strip.mjs";

const key = "s".repeat(48);
const profiles = "server,sample,notify";
const now = Date.parse("2026-12-26T08:42:00.000Z");
const item = { rule_id: "INS-002", severity: "WARNING", state: "OPEN", data_stale: false, delivery_problem: null };
const urgent = { ...item, rule_id: "JRN-002", severity: "CRITICAL" };
const body = { active: [item], trial_count: 0, generated_at: new Date(now).toISOString(),
  sending_paused: false, degraded: false, monitoring: "live" };
const ok = data => ({ ok: true, json: async () => data });

test("no request without Notify, bad or absent key fails closed when Notify is expected", async () => {
  let requests = 0;
  const get = () => { requests++; };
  for (const p of [undefined, "", "server,link,notify-db"]) {
    assert.deepEqual(await createAlertStrip({ profiles: p, key, get })(), { enabled: false });
  }
  for (const k of [undefined, "", "@generate@", key.slice(0, 31), key + "!"])
    assert.equal(await createAlertStrip({ profiles, key: k, get })(), null);
  assert.equal(requests, 0);
});

test("one fixed GET per burst, no passthrough, critical first and unacknowledged first in a level", async () => {
  const calls = [];
  const ack = { ...item, state: "ACKNOWLEDGED" };
  const get = async (...args) => {
    calls.push(args);
    return ok({ ...body, details: "hidden", active: [ack, { ...item, id: "hidden", note: "hidden" }, urgent] });
  };
  const read = createAlertStrip({ profiles, key, get, now: () => now });
  const values = await Promise.all(Array.from({ length: 12 }, () => read()));
  values.push(await read());
  assert.equal(calls.length, 1);
  const [[url, init]] = calls;
  assert.equal(url, "http://notify:8095/api/v1/notify/dashboard-strip");
  assert.deepEqual(init.headers, { "X-NYFlow-Strip-Key": key });
  assert.equal(init.redirect, "error");
  assert.equal(init.method ?? "GET", "GET");
  assert.ok(init.signal instanceof AbortSignal);
  for (const data of values) assert.deepEqual(data, { enabled: true, ...body, active: [urgent, item, ack] });
});

test("malformed, old or unexpected answers are never treated as no active alerts", async () => {
  const badItems = [{ rule_id: "private" }, { severity: "toString" }, { state: "RESOLVED" },
    { data_stale: 0 }, { delivery_problem: "private" }];
  for (const patch of [{ active: null }, { trial_count: -1 }, { trial_count: "2" }, { sending_paused: null },
    { monitoring: "private" }, { degraded: 0 }, { generated_at: "wrong" },
    ...[-61000, 61000].map(ms => ({ generated_at: new Date(now + ms).toISOString() })),
    ...badItems.map(x => ({ active: [{ ...item, ...x }] }))]) {
    const read = createAlertStrip({ profiles, key, now: () => now, get: () => ok({ ...body, ...patch }) });
    assert.equal(await read(), null);
  }
});

test("a failed poll discards old results, logs no secrets and recovers automatically", async () => {
  let clock = now;
  const logs = [];
  const results = [ok(body), { ok: false }, null, ok({ ...body, active: [] })];
  const read = createAlertStrip({ profiles, key, now: () => clock, log: (...args) => logs.push(args),
    get: async () => { const r = results.shift(); if (!r) throw Error(key); return r; } });
  assert.equal((await read()).active.length, 1);
  for (let i = 0; i < 2; i++) {
    clock += 10001;
    assert.equal(await read(), null);
  }
  clock += 10001;
  assert.equal((await read()).active.length, 0);
  assert.deepEqual(logs, [["notify_strip_unavailable"], ["notify_strip_recovered"]]);
});

const file = name => readFileSync(new URL("../nyflow-insight/app/public/" + name, import.meta.url), "utf8");
test("only logged-in reports load the widget, independently of the report and outside print output", () => {
  for (const name of ["index", "journey", "overview", "boxes"]) {
    const page = file(name + ".html");
    const count = ["index", "journey"].includes(name) ? 1 : 0;
    assert.equal(page.split('id="notifyStrip"').length - 1, count);
    assert.equal(page.split('src="/alert-strip.js"').length - 1, count);
  }
  assert.match(file("app.css"), /@media print\s*\{\s*#notifyStrip\s*\{\s*display:\s*none/);
});

// เลียนแบบเฉพาะ DOM ที่ใช้ และขยับรอบตรวจด้วยมือเพื่อทดสอบการฟื้นตัวโดยไม่ต้องรอ 30 วินาที
async function widget(...answers) {
  const listeners = {}, requests = [];
  let tick;
  class Element {
    children = [];
    attributes = {};
    get childElementCount() { return this.children.length; }
    get textContent() { return this.children.map(n => n.textContent ?? n).join(""); }
    set textContent(t) { this.replaceChildren(t); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(k, v) { this.attributes[k] = v; }
    addEventListener(k, fn) { this[k] = fn; }
  }
  const root = new Element();
  const document = { hidden: false, createElement: () => new Element(), getElementById: () => root,
    addEventListener(k, fn) { listeners[k] = fn; }, removeEventListener(k) { delete listeners[k]; } };
  vm.runInNewContext(file("alert-strip.js"), {
    document, AbortSignal, clearTimeout() { tick = undefined; },
    setTimeout(fn, ms) { tick = { fn, ms }; },
    fetch: async (url, options) => {
      requests.push([url, options]);
      const answer = answers.shift();
      if (typeof answer === "number") return { ok: false, status: answer };
      return ok({ enabled: true, ...body, ...answer });
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const [head, list] = root.children;
  const [summary, context, button] = head.children;
  const at = context.children.at(-1);
  return { root, list, summary, at, button, document, listeners, requests, tick: () => tick, next: () => tick.fn() };
}

test("trial, off, unavailable and normal are distinct even when the screen has no incident", async () => {
  const ui = await widget({ active: [], monitoring: "off" }, { active: [], monitoring: "trial", trial_count: 3 },
    { active: [], degraded: true }, { active: [], sending_paused: true }, { active: [] }, 401);
  assert.match(ui.summary.textContent, /ยังไม่เปิด/);
  await ui.next();
  assert.match(ui.summary.textContent, /ทดลอง.*3/);
  assert.doesNotMatch(ui.summary.textContent, /วิกฤต|ไม่มีเหตุ/);
  await ui.next();
  assert.match(ui.summary.textContent, /ข้อมูล/);
  assert.doesNotMatch(ui.summary.textContent, /ไม่มีเหตุ/);
  await ui.next();
  assert.match(ui.summary.textContent, /พักส่ง/);
  await ui.next();
  assert.match(ui.summary.textContent, /ไม่มีเหตุ/);
  await ui.next();
  assert.match(ui.summary.textContent, /เข้าสู่ระบบ/);
  assert.equal(ui.at.textContent, "");
});

test("read-only, expansion survives refresh, stale and delivery warnings visible, failure clears list", async () => {
  const both = { active: [urgent, { ...urgent, rule_id: "OTHER" },
    { ...item, state: "RECOVERY_PENDING", data_stale: true, delivery_problem: "no_route" }], trial_count: 1 };
  const ui = await widget(both, both, { ...both, trial_count: 2 }, 503, { active: [{ ...item, state: "ACKNOWLEDGED" }] });
  assert.match(ui.at.textContent, /15:42/);
  assert.match(ui.summary.textContent, /วิกฤต.*ER/);
  assert.match(ui.summary.textContent, /ติดตาม 3 เหตุ.*วิกฤต 2 เหตุ.*รอรับทราบ 2 เหตุ.*ไม่รวมเหตุทดลอง 1/);
  assert.match(ui.summary.textContent, /ล่าช้า/);
  assert.match(ui.summary.textContent, /ส่งข้อความ/);
  assert.equal(ui.list.hidden, true);
  ui.button.click();
  assert.match(ui.list.textContent, /IPD.*รอยืนยัน/);
  await ui.next();
  await ui.next();
  assert.equal(ui.list.hidden, false);
  assert.equal(ui.button.attributes["aria-expanded"], "true");
  await ui.next();
  assert.match(ui.summary.textContent, /ประสาน IT/);
  assert.doesNotMatch(ui.root.textContent, /IPD|วิกฤต/);
  assert.equal(ui.list.hidden, true);
  assert.equal(ui.tick().ms, 30000);
  await ui.next();
  assert.match(ui.summary.textContent, /รับทราบแล้ว/);
  assert.equal(ui.button.hidden, true);
  for (const [p, opts] of ui.requests) {
    assert.equal(p, "/api/notify/alert-strip");
    assert.equal(opts.method ?? "GET", "GET");
    assert.equal(opts.headers, undefined);
    assert.equal(opts.cache, "no-store");
  }
});

test("hidden tabs pause and refresh on return, disabled profile stops polling", async () => {
  const ui = await widget({}, { enabled: false });
  ui.document.hidden = true;
  await ui.listeners.visibilitychange();
  assert.equal(ui.tick(), undefined);
  ui.document.hidden = false;
  await ui.listeners.visibilitychange();
  assert.equal(ui.requests.length, 2);
  assert.equal(ui.root.hidden, true);
  assert.equal(ui.tick(), undefined);
  assert.equal(ui.listeners.visibilitychange, undefined);
});
