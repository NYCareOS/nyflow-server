// แถบเดียวกันทั้ง Dashboard และ Journey เสมอ แม้รายงานด้านล่างจะเป็นวันย้อนหลัง
(() => {
  const root = document.getElementById("notifyStrip");
  if (!root) return;
  const titles = {
    "INS-001": "สรุปเช้าโรงพยาบาล",
    "INS-002": "IPD · เตียงใกล้เต็ม",
    "JRN-001": "OPD · คิวรอตรวจหนาแน่น",
    "JRN-002": "ER · รอพบแพทย์เกินเกณฑ์ ESI",
    "MON-001": "IT · ข้อมูล HiWin ล่าช้า",
    OTHER: "เหตุแจ้งเตือนอื่น",
  };
  const levels = { CRITICAL: "วิกฤต", WARNING: "เฝ้าระวัง", WATCH: "เฝ้าดู", INFO: "ข้อมูล" };
  const states = { OPEN: "ยังไม่รับทราบ", ACKNOWLEDGED: "รับทราบแล้ว", RECOVERY_PENDING: "รอยืนยันว่าปกติ" };
  const clock = new Intl.DateTimeFormat("th-TH", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  function make(tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  const head = make("div", "ns-head");
  const summary = make("div", "ns-summary", "กำลังตรวจการแจ้งเตือน…");
  summary.setAttribute("role", "status");
  const at = make("span", "ns-time");
  const context = make("span", "ns-context", "แจ้งเตือนปัจจุบัน · ดูอย่างเดียว");
  context.append(at);
  const toggle = make("button", "ns-more");
  const list = make("ul", "ns-list");
  list.id = "notifyMore";
  toggle.type = "button";
  toggle.setAttribute("aria-controls", list.id);
  toggle.hidden = list.hidden = true;
  let expanded = false, last;
  function expand(on) {
    expanded = on;
    list.hidden = !on;
    toggle.setAttribute("aria-expanded", String(on));
    toggle.textContent = on ? "ย่อรายการ" : "ดูอีก " + list.childElementCount + " เหตุ";
  }
  toggle.addEventListener("click", () => expand(!expanded));
  head.append(summary, context, toggle);
  root.append(head, list);

  function row(item, tag) {
    const line = make(tag, "ns-row");
    const { severity, state, rule_id, data_stale, delivery_problem } = item;
    if (!Object.hasOwn(levels, severity) || !Object.hasOwn(states, state) || !Object.hasOwn(titles, rule_id))
      throw Error("invalid alert");
    const note = [states[state]];
    if (data_stale) note.push("ข้อมูลอาจล่าช้า");
    if (delivery_problem) note.push("ส่งข้อความไม่ได้");
    line.append(make("span", "ns-level " + severity, levels[severity]),
      make("strong", "ns-title", titles[rule_id]), make("span", "ns-state", note.join(" · ")));
    return line;
  }

  function draw(data) {
    // ปรับเวลาแยกจากข้อความ เพื่อไม่ให้โปรแกรมอ่านหน้าจออ่านซ้ำเมื่อไม่มีเหตุใหม่
    const { generated_at, ...body } = data;
    const { active, monitoring, trial_count, degraded, sending_paused } = body;
    const [top, ...more] = active;
    at.textContent = "ตรวจล่าสุด " + clock.format(new Date(generated_at)) + " น.";
    const version = JSON.stringify(body);
    if (version === last) return;

    const notes = [];
    if (degraded) notes.push("Notify ได้ข้อมูลไม่ครบหรือไม่ทันเวลา");
    if (sending_paused) notes.push("พักส่งข้อความ");
    if (monitoring === "off") notes.push("ยังไม่เปิดกฎเฝ้าระวัง");
    if (monitoring === "trial") notes.push("กฎอยู่ในโหมดทดลอง");
    if (more.some(i => i.data_stale)) notes.push("บางเหตุมีข้อมูลล่าช้า");
    if (more.some(i => i.delivery_problem)) notes.push("ส่งข้อความบางรายการไม่ได้");

    const warnings = degraded || sending_paused || active.some(i => i.data_stale || i.delivery_problem);
    const lines = [];
    if (top) lines.push(row(top, "div"));
    else if (monitoring === "live" && !degraded) lines.push(make("span", "ns-empty", "ไม่มีเหตุแจ้งเตือนค้างในกฎที่เปิดใช้"));
    if (notes.length) lines.push(make("span", "ns-note", notes.join(" · ")));
    const counts = [];
    if (top && (more.length || trial_count)) counts.push("ติดตาม " + active.length + " เหตุ");
    const critical = active.filter(i => i.severity === "CRITICAL").length;
    if (critical > 1) counts.push("วิกฤต " + critical + " เหตุ");
    if (more.some(i => i.state === "OPEN")) counts.push("รอรับทราบ " + active.filter(i => i.state === "OPEN").length + " เหตุ");
    if (trial_count) counts.push((top ? "ไม่รวม" : "") + "เหตุทดลอง " + trial_count + " รายการ");
    if (counts.length) lines.push(make("span", "ns-counts", counts.join(" · ")));
    const rows = more.map(item => row(item, "li"));
    root.className = top?.severity === "CRITICAL" ? "ns-critical" :
      warnings || top?.severity === "WARNING" ? "ns-warn" : "";
    summary.replaceChildren(...lines);
    list.replaceChildren(...rows);
    toggle.hidden = !rows.length;
    expand(expanded && rows.length > 0);
    last = version;
  }

  function unavailable(message) {
    if (summary.textContent === message) return;
    last = undefined;
    root.className = "ns-warn";
    at.textContent = "";
    summary.textContent = message;
    list.replaceChildren();
    toggle.hidden = true;
    expand(false);
  }

  let timer, loading = false;
  async function refresh() {
    clearTimeout(timer);
    if (loading || document.hidden) return;
    loading = true;
    try {
      const r = await fetch("/api/notify/alert-strip", { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000) });
      if (r.status === 401 || r.status === 403) {
        unavailable(r.status === 401 ? "ดูการแจ้งเตือนไม่ได้ กรุณาเข้าสู่ระบบอีกครั้ง" : "ไม่มีสิทธิ์ดูการแจ้งเตือน โปรดติดต่อ IT");
        return;
      }
      if (!r.ok) throw Error("unavailable");
      const data = await r.json();
      if (data.enabled === false) {
        root.hidden = true;
        document.removeEventListener("visibilitychange", refresh);
        return;
      }
      draw(data);
    } catch {
      unavailable("ตรวจสอบการแจ้งเตือนไม่ได้ โปรดประสาน IT ผ่านช่องทางปกติ ระบบจะลองใหม่ใน 30 วินาที");
    } finally {
      loading = false;
      if (!root.hidden && !document.hidden) timer = setTimeout(refresh, 30000);
    }
  }
  document.addEventListener("visibilitychange", refresh);
  refresh();
})();
