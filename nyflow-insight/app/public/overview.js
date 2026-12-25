const el = id => document.getElementById(id);
let rough = false; // ยอดปัดทีละ 5 มาจาก server
const number = n => n == null ? "—" : n === -3 ? "0–4" : n.toLocaleString("th-TH"), about = n => (rough && n > 0 ? "ราว " : "") + number(n);
function chart(id, labels, values) {
  const max = Math.max(1, ...values); // -3 (0–4) และ null ไม่มีแท่ง
  el(id).replaceChildren(...labels.map((label, i) => {
    const row = document.createElement("div");
    row.className = "row";
    const name = document.createElement("span");
    name.textContent = label;
    const bar = document.createElement("meter");
    bar.max = max;
    bar.value = Math.max(0, values[i] ?? 0);
    bar.setAttribute("aria-hidden", "true");
    if (values[i] === null || values[i] < 0) bar.style.visibility = "hidden";
    const value = document.createElement("output");
    value.textContent = number(values[i]);
    row.append(name, bar, value);
    return row;
  }));
}
function draw(d) {
  el("demo").hidden = !d.demo;
  el("board").hidden = true;
  const labels = { waiting: "กำลังรอข้อมูล", paused: "หยุดแสดงยอดชั่วคราว", stale: "ข้อมูลอาจล่าช้า", partial: "ข้อมูลไม่ครบบางส่วน ดึงเมื่อ", ready: "ดึงข้อมูลเมื่อ" };
  el("status").className = d.state === "ready" ? "" : "warn";
  el("status").textContent = [labels[d.state], d.at].filter(Boolean).join(" ");
  if (!d.visits) return;
  rough = d.rounded === true;
  el("rounded").hidden = !rough;
  ["total", "opd", "er"].forEach((id, i) => el(id).textContent = about(d.visits[i]));
  el("erOpd").hidden = el("erNote").hidden = !d.origin;
  if (d.origin) el("erOpd").textContent = d.origin.ok ? "OPD ส่งเข้า ER: " + about(d.origin.opd) + " ราย (แยกนับ)" : "OPD ส่งเข้า ER: อ่านจาก Link ไม่ได้";
  const b = d.beds;
  el("occupancy").textContent = !b ? "—" : b.used < 0 ? "น้อย" : rough && b.used ? "ราว " + Math.round(100 * b.used / b.capacity) + "%" : Math.round(100 * b.used / b.capacity) + "%";
  el("capacity").textContent = !b ? "เฉพาะหอที่ระบุเตียง" : b.used < 0 ? "ใช้ 0–4 จาก " + number(b.capacity) + " เตียง" : b.used > b.capacity
    ? "เกินความจุ " + about(b.used - b.capacity) + " เตียง"
    : rough && b.used === b.capacity ? "เต็มหรือเกือบเต็ม จาก " + number(b.capacity) + " เตียง"
    : "ว่าง " + about(b.capacity - b.used) + " จาก " + number(b.capacity) + " เตียง";
  chart("wait", ["ต่ำกว่า 10 นาที", "10–29 นาที", "30–59 นาที", "60 นาทีขึ้นไป", "ไม่มีเวลาเริ่ม"], d.wait);
  chart("levels", ["ระดับ 1–2", "ระดับ 3", "ระดับ 4", "ระดับ 5", "ไม่ระบุระดับ"], d.levels);
  el("board").hidden = false;
}
async function refresh() {
  try {
    const r = await fetch("/api/overview", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(String(r.status));
    draw(await r.json());
  } catch (e) {
    el("board").hidden = true;
    el("status").className = "warn";
    el("status").textContent = e.message === "403" ? "เครื่องนี้ไม่มีสิทธิ์ดูภาพรวม" : "เชื่อมต่อไม่ได้ จะลองใหม่ในหนึ่งนาที";
  }
  setTimeout(refresh, 60000);
}
refresh();
