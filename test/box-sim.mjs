// กล่องสแกนจำลอง ทำตามกติกาคิวของโปรแกรมกล่องจริง (sendScan และ loop ใน rx-scanner-esp32s3.ino):
// คิว 30 รายการ, 401 = เก็บไว้ลองใหม่ใน 10 วิ, ต่อไม่ได้/5xx = 3 วิ, คำตอบอื่นรวม 403 = ถือว่าจบและทิ้งรายการ
const { URL_, KEY, FIRST, COUNT, EVERY } = process.env, q = [], out = { fired: 0, acked: 0, dropped: 0, full: 0, codes: {} };
const boot = Math.random().toString(16).slice(2, 10), sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => { for (let i = 0; i < +COUNT; i++) { out.fired++; q.length < 30 ? q.push(i) : out.full++; await sleep(+EVERY); } out.end = true; })();
while (!out.end || q.length) {
  if (!q.length) { await sleep(20); continue; }
  let code = 0;
  try { const r = await fetch(URL_ + "/api/dispense", { method: "POST", headers: { "X-Scanner-Key": KEY }, signal: AbortSignal.timeout(5000), body: JSON.stringify({ code_type: "hn", code_value: String(+FIRST + q[0]), station: "OPD-RX-1", client_scan_id: `e-${boot}-${q[0]}` }) }); await r.text(); code = r.status; } catch { /* ต่อไม่ได้ */ }
  out.codes[code] = (out.codes[code] || 0) + 1;
  if (code === 401) { await sleep(10000); continue; }
  if (!code || code >= 500) { await sleep(3000); continue; }
  code < 300 ? out.acked++ : out.dropped++; q.shift();
}
console.log(JSON.stringify(out));
