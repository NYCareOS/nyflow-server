// ปลายทางตายตัว ไม่ส่งต่อ URL, cookie หรือสิทธิ์ผู้ใช้ และไม่รับข้อความอิสระจาก Notify
const URL = "http://notify:8095/api/v1/notify/dashboard-strip";
const RULES = new Set(["INS-001", "INS-002", "JRN-001", "JRN-002", "MON-001", "OTHER"]);
const SEVERITIES = ["CRITICAL", "WARNING", "WATCH", "INFO"];
const STATES = ["OPEN", "ACKNOWLEDGED", "RECOVERY_PENDING"];

function project(data, now) {
  const { active, trial_count, generated_at, sending_paused, degraded, monitoring } = data;
  const timestamp = Date.parse(generated_at);
  if (!Array.isArray(active) || !Number.isSafeInteger(trial_count) || trial_count < 0 ||
      typeof sending_paused !== "boolean" || typeof degraded !== "boolean" ||
      !["off", "trial", "live"].includes(monitoring) || !Number.isFinite(timestamp) ||
      Math.abs(now - timestamp) > 60000 || new Date(timestamp).toISOString() !== generated_at)
    throw Error("invalid summary");

  const items = active.map(({ rule_id, severity, state, data_stale, delivery_problem }) => {
    if (!RULES.has(rule_id) || !SEVERITIES.includes(severity) || !STATES.includes(state) ||
        typeof data_stale !== "boolean" || ![null, "privacy_blocked", "no_route"].includes(delivery_problem))
      throw Error("invalid alert");
    return { rule_id, severity, state, data_stale, delivery_problem };
  });
  items.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
    || STATES.indexOf(a.state) - STATES.indexOf(b.state));
  return { enabled: true, active: items, trial_count, generated_at, sending_paused, degraded, monitoring };
}

// แบ่งผลอ่านระหว่างจอในช่วงสั้น ๆ เท่านั้น เมื่ออ่านไม่ได้ให้ทิ้งผลเดิมเสมอ
export function createAlertStrip({ profiles = "", key = "", get = fetch, now = Date.now, log = () => {} }) {
  if (!profiles.split(",").some(p => ["notify", "*"].includes(p.trim())))
    return async () => ({ enabled: false });
  let pending, value, expires = 0, failing = false;
  async function load() {
    try {
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(key)) throw Error("missing key");
      const response = await get(URL, {
        headers: { "X-NYFlow-Strip-Key": key }, redirect: "error", signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) throw Error("unavailable");
      value = project(await response.json(), now());
      if (failing) log("notify_strip_recovered");
      failing = false;
    } catch {
      value = null;
      if (!failing) log("notify_strip_unavailable");
      failing = true;
    }
    expires = now() + 10000;
    return value;
  }
  return async () => {
    if (now() < expires) return value;
    pending ??= load().finally(() => { pending = null; });
    return pending;
  };
}
