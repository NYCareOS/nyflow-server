import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http"; import net from "node:net";
import { createBoxes, createPeople } from "../nyflow-insight/app/boxes.mjs";
import { createStore, createScanServer } from "../nyflow-insight/app/scan.mjs";

const dirs = []; test.after(() => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "boxes-")); dirs.push(d); return d; };
const A = { action: "add", name: "ช่อง 1", room: "pharmacy", ip: "10.0.0.21", screens: "10.0.0.31" }, B = { ...A, name: "ช่อง 2", ip: "10.0.0.22", screens: "10.0.0.32" };

test("รหัสออกครั้งเดียว ไฟล์และหน้าเว็บไม่มีรหัสจริง และกล่องรับรูปแบบนี้ได้", () => {
  const d = tmp(), x = createBoxes({ dir: d }), { key } = x.change("it", A);
  assert.match(key, /^[a-z0-9-]{16,64}$/);
  assert.ok(!fs.readFileSync(path.join(d, "scan-boxes.json"), "utf8").includes(key));
  assert.ok(!JSON.stringify(x.view()).includes(key)); assert.equal(x.view().boxes[0].key, undefined);
  assert.equal(createBoxes({ dir: d }).match("10.0.0.21", key).deny, null, "เริ่มใหม่แล้วยังรู้จัก");
});
test("ปิดหรือเปลี่ยนเครื่องหนึ่งกล่อง อีกกล่องไม่กระทบ รหัสเดิมตายทันที", () => {
  const x = createBoxes({ dir: tmp() }), a = x.change("it", A), b = x.change("it", B);
  x.change("it", { action: "off", id: a.id });
  assert.equal(x.match("10.0.0.21", a.key).deny, "off"); assert.equal(x.match("10.0.0.22", b.key).deny, null);
  const a2 = x.change("rx", { action: "replace", id: a.id, ip: "10.0.0.29" });
  assert.equal(x.match("10.0.0.21", a.key), null); assert.equal(x.match("10.0.0.29", a2.key).deny, null);
  const v = x.view(); assert.equal(v.boxes[0].name, "ช่อง 1"); assert.deepEqual(v.boxes[0].screens, ["10.0.0.31"]);
  assert.deepEqual(v.audit.map(y => y.who), ["rx", "it", "it", "it"]);
});
test("ค่าผิด IP ซ้ำ และลบกล่องที่ยังเปิด: ปฏิเสธโดยไม่เปลี่ยนอะไร", () => {
  const x = createBoxes({ dir: tmp() }), a = x.change("it", A), before = JSON.stringify(x.view());
  for (const y of [{ ...B, ip: "10.0.0.21" }, { ...B, name: "ช่อง 1" }, { ...B, ip: "999.1.1.1" }, { ...B, ip: "127.0.0.1" }, { ...B, room: "ward" }, { ...B, name: " " }, { ...B, screens: "x" }, { action: "remove", id: a.id }, { action: "off", id: "ไม่มี" }, { action: "constructor" }, null]) assert.throws(() => x.change("it", y));
  assert.equal(JSON.stringify(x.view()), before);
});
test("เขียนทะเบียนไม่ได้: กล่องเดิมใช้ต่อได้ และไม่แจกรหัสที่ใช้ไม่ได้", () => {
  const d = tmp(), x = createBoxes({ dir: d }), a = x.change("it", A);
  fs.mkdirSync(path.join(d, "scan-boxes.json.tmp"));
  assert.throws(() => x.change("it", { action: "replace", id: a.id })); assert.equal(x.match("10.0.0.21", a.key).deny, null);
});
test("คนใช้หน้าจัดการ: IT แก้ได้ ห้องยาดูอย่างเดียว ใส่ผิดล็อกเฉพาะชื่อนั้น", () => {
  let t = 0; const h = s => "Basic " + Buffer.from(s).toString("base64"), x = createPeople("it:aaaaaaaaaaaa", "rx:bbbbbbbbbbbb", "cccccccccccc", () => t);
  assert.deepEqual(x.who(h("it:aaaaaaaaaaaa")), { name: "it", admin: true }); assert.deepEqual(x.who(h("rx:bbbbbbbbbbbb")), { name: "rx", admin: false });
  for (const bad of [undefined, "", "Basic", "Bearer x", h("it"), h(":aaaaaaaaaaaa"), h("no:aaaaaaaaaaaa"), h("rx:aaaaaaaaaaaa")]) assert.equal(x.who(bad), null);
  for (let i = 0; i < 9; i++) assert.equal(x.who(h("rx:ผิด")), null); // รวมกับที่ผิดข้างบน = 10
  assert.equal(x.who(h("rx:bbbbbbbbbbbb")), false); assert.equal(x.who(h("it:aaaaaaaaaaaa")).name, "it", "คนดูใส่ผิดต้องไม่ล็อก IT");
  t = 60001; assert.equal(x.who(h("rx:bbbbbbbbbbbb")).name, "rx");
  for (const [a, v] of [["it:cccccccccccc", ""], ["it:aaaaaaaaaaaa", "rx:cccccccccccc"], ["it:สั้น", ""], ["", "rx:bbbbbbbbbbbb"], ["it:aaaaaaaaaaaa", "it:bbbbbbbbbbbb"], ["it:aaaaaaaaaaaa", "rx:aaaaaaaaaaaa"]]) assert.throws(() => createPeople(a, v, "cccccccccccc"));
  assert.equal(createPeople("", "", "x").on, false);
});
test("ดูอย่างเดียว: ไม่ได้ประวัติ IP แปลก ค่าใน .env หรือรหัส", () => {
  const x = createBoxes({ dir: tmp(), envIps: ["10.0.0.99"] }), { key } = x.change("it", A); x.stranger("10.0.0.88");
  const v = x.view(false); assert.deepEqual(Object.keys(v), ["startedAt", "boxes"]); assert.equal(v.boxes[0].name, "ช่อง 1");
  assert.ok(![key, "10.0.0.99", "10.0.0.88"].some(s => JSON.stringify(v).includes(s)));
});
test("กล่องเงียบ: เตือนเมื่อครบ 2 นาทีนับจากที่ตอบครั้งล่าสุด หนึ่งครั้งต่อเหตุ และบอกเมื่อกลับมา", async () => {
  let t = 1e6; const logs = [], d = tmp(); createBoxes({ dir: d }).change("it", A);
  const F = path.join(d, "scan-boxes.json"), raw = JSON.parse(fs.readFileSync(F)); raw.boxes[0].ip = "127.0.0.1"; fs.writeFileSync(F, JSON.stringify(raw));
  const s = net.createServer().listen(0, "127.0.0.1"); await new Promise(r => s.on("listening", r)); const { port } = s.address(); await new Promise(r => s.close(r));
  const x = createBoxes({ dir: d, now: () => t, log: (e, y) => logs.push([e, y]) }), one = () => x.view().boxes[0];
  // ตอบ = พอร์ตปิด, ไม่ตอบ = ปลายทางที่ไม่มีเส้นทาง จำลองด้วยเวลารอสั้นมากไม่ได้แน่นอน จึงแทน net.connect
  const real = net.connect, mute = on => { net.connect = on ? () => { const q = new net.Socket(); setImmediate(() => q.emit("error", Object.assign(Error(), { code: "EHOSTUNREACH" }))); return q; } : real; }, look = () => x.probe({ port, wait: 400 });
  try {
    await look(); assert.equal(one().up, true); assert.equal(one().silent, false);
    mute(true); t += 30e3; await look(); assert.deepEqual([one().up, one().silent], [false, false]);
    t += 89999; await look(); assert.equal(one().silent, false, "1:59.999 ยังไม่เตือน"); assert.equal(logs.length, 0);
    t += 1; assert.equal(one().silent, true, "ครบ 2 นาทีต้องเตือน"); await look(); t += 30e3; await look();
    assert.deepEqual(logs, [["box_silent", { box: "ช่อง 1", room: "pharmacy" }]]);
    x.change("it", { action: "off", id: one().id }); assert.equal(one().silent, false, "กล่องที่ปิดไว้ไม่เตือน");
    x.change("it", { action: "on", id: one().id }); assert.equal(one().silent, false, "เปิดใหม่เริ่มนับใหม่"); logs.length = 0;
    await look(); t += 120e3; await look(); assert.equal(one().silent, true, "กล่องที่ไม่เคยตอบก็ต้องเตือน");
    mute(false); t += 60e3; await look(); assert.equal(one().silent, false);
    assert.deepEqual(logs, [["box_silent", { box: "ช่อง 1", room: "pharmacy" }], ["box_back", { box: "ช่อง 1", room: "pharmacy", minutes: 3 }]]);
  } finally { net.connect = real; }
});
test("HTTP: กล่องในทะเบียนกับกล่อง .env อยู่ร่วมกัน ป้ายแยกจอ และตอบ 401 เพื่อให้กล่องเก็บสแกน", async () => {
  const dir = tmp(), store = createStore({ dir }), envKey = "old-shared-room-key-1";
  // ทะเบียนรับ IP จริงเท่านั้น ชุดทดสอบจึงเขียน loopback ลงไฟล์เอง
  const seed = createBoxes({ dir }), a = seed.change("it", A), b = seed.change("it", B), F = path.join(dir, "scan-boxes.json"), raw = JSON.parse(fs.readFileSync(F));
  raw.boxes[0].ip = "127.0.0.1"; raw.boxes[0].screens = ["::1"]; fs.writeFileSync(F, JSON.stringify(raw));
  const boxes = createBoxes({ dir }), rooms = {}, srv = createScanServer({ rooms, boxes, store }); await new Promise(r => srv.listen(0, "::", r));
  const call = (method, p, key, data, host = "127.0.0.1") => new Promise((ok, no) => http.request({ host, port: srv.address().port, path: p, method, headers: key ? { "X-Scanner-Key": key } : {} }, r => { let s = ""; r.on("data", c => s += c).on("end", () => ok({ code: r.statusCode, s, j: JSON.parse(s) })); }).on("error", no).end(data && JSON.stringify(data)));
  const scan = (key, hn, id, host) => call("POST", "/api/dispense", key, { code_type: "hn", code_value: hn, client_scan_id: id }, host);
  assert.equal((await call("GET", "/health")).code, 200); assert.equal((await call("POST", "/api/scanner/check", a.key)).s, '{"check":"rx1","result":"ready"}');
  assert.equal((await scan(a.key, "101", "a1")).code, 201);
  assert.equal((await scan(b.key, "102", "b1")).code, 401); assert.equal((await call("POST", "/api/scanner/check", b.key)).code, 403);
  assert.equal(boxes.view().boxes[1].clash.ip, "127.0.0.1");
  assert.equal((await scan("wrong-key-wrong-key", "103", "x")).code, 401); assert.equal(boxes.view().boxes[0].fault.why, "key");
  assert.equal((await scan("wrong-key-wrong-key", "103", "x", "::1")).code, 401, "IP แปลกต้องไม่ได้ 403 เพราะกล่องจะทิ้งสแกน"); assert.equal(boxes.view().strangers[0].ip, "::1");
  assert.equal((await scan(a.key, "104", "a2")).code, 201); assert.equal(boxes.view().boxes[0].fault, null);
  const f = (await call("GET", "/api/notify?since=0", null, null, "::1")).j; assert.deepEqual(f.events.map(x => x.sound), ["saved", "key_rejected", "saved"]); assert.ok(f.events.every(x => Object.keys(x).join() === "id,color,sound"), "จอไม่เห็นรหัสกล่อง");
  assert.equal((await call("GET", "/api/notify?since=0")).code, 403);
  rooms.er = { key: envKey, ips: ["127.0.0.1"], screens: [] }; assert.equal((await scan(envKey, "105", "e1")).code, 201); assert.equal((await scan(a.key, "106", "a3")).code, 201);
  assert.deepEqual(store.pending().map(x => [x.hn, x.room]), [["101", "pharmacy"], ["104", "pharmacy"], ["105", "er"], ["106", "pharmacy"]]);
  assert.ok(!/"10[1-6]"/.test(JSON.stringify(boxes.view())), "หน้าจัดการไม่มี HN"); srv.closeAllConnections(); srv.close();
});
test("ตรวจว่ากล่องเปิดอยู่โดยไม่แก้โปรแกรมกล่อง: พอร์ตปิด = เปิดอยู่, เงียบ = ไม่ตอบ", async () => {
  const d = tmp(), x = createBoxes({ dir: d }); x.change("it", A); x.change("it", { ...B, ip: "192.0.2.1" });
  const F = path.join(d, "scan-boxes.json"), raw = JSON.parse(fs.readFileSync(F)); raw.boxes[0].ip = "127.0.0.1"; fs.writeFileSync(F, JSON.stringify(raw));
  const s = net.createServer().listen(0); await new Promise(r => s.on("listening", r)); const { port } = s.address(); await new Promise(r => s.close(r));
  const y = createBoxes({ dir: d }); await y.probe({ port, wait: 400 }); assert.deepEqual(y.view().boxes.map(b => b.up), [true, false]);
});
