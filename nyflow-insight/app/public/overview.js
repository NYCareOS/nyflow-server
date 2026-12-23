const el = id => document.getElementById(id);
const number = n => n == null ? "—" : n.toLocaleString("th-TH");
function chart(id, labels, values) {
  const max = Math.max(1, ...values);
  el(id).replaceChildren(...labels.map((label, i) => {
    const row = document.createElement("div");
    row.className = "row";
    const name = document.createElement("span");
    name.textContent = label;
    const bar = document.createElement("meter");
    bar.max = max;
    bar.value = values[i] ?? 0;
    bar.setAttribute("aria-hidden", "true");
    if (values[i] === null) bar.style.visibility = "hidden";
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
  ["total", "opd", "er"].forEach((id, i) => el(id).textContent = number(d.visits[i]));
  const b = d.beds;
  el("occupancy").textContent = b ? Math.round(100 * b.used / b.capacity) + "%" : "—";
  el("capacity").textContent = !b ? "เฉพาะหอที่ระบุเตียง" : b.used > b.capacity
    ? "เกินความจุ " + number(b.used - b.capacity) + " เตียง"
    : "ว่าง " + number(b.capacity - b.used) + " จาก " + number(b.capacity) + " เตียง";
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
