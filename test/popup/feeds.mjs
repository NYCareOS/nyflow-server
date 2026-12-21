// ตัวรับสแกนจริงของ NYFlow (8080) และตัวจำลองรูปแบบ BETA (8081) ข้อมูลสมมติ
import http from "node:http"; import fs from "node:fs";
import { createStore, createScanServer } from "/app/scan.mjs";
const K = "test-scanner-key-rx-01", dir = fs.mkdtempSync("/tmp/q"), L = "127.0.0.1";
const rooms = { pharmacy: { key: K, ips: [L], screens: [L] }, er: { key: K + "er", ips: ["127.0.0.2"], screens: [L] } };
createScanServer({ store: createStore({ dir }), rooms }).listen(8080);
createScanServer({ store: createStore({ dir }), rooms: { pharmacy: { key: K, ips: [L], screens: [] } } }).listen(8082);
http.createServer((q, r) => { r.setHeader("Content-Type", "application/json"); r.end(JSON.stringify({ boot_id: "b", room: "pharmacy", count_rx: true, last_id: 2, events: [{ id: 1, status: "saved", saved: 3 }, { id: 2, status: "no_rx_today", saved: 0 }], url: q.url })); }).listen(8081);
http.createServer((q, r) => { r.writeHead(302, { Location: "http://127.0.0.1:8081/api/notify" }); r.end(); }).listen(8083);
const send = (hn, id, key = K, localAddress = L) => new Promise(ok => { const r = http.request({ host: L, port: 8080, localAddress, method: "POST", path: "/api/dispense", headers: { "X-Scanner-Key": key } }, x => { x.resume(); x.on("end", ok); }); r.end(JSON.stringify({ code_type: "hn", code_value: hn, client_scan_id: id })); });
await send("0012", "a"); await send("12", "b"); await send("bad", "c"); await send("99", "d", "wrong"); await send("12", "e", K + "er", "127.0.0.2"); console.log("ready");
