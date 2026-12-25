import { isIPv4 } from "node:net";
import { complete } from "./health.mjs";
import { FEW } from "./publish.mjs";
import { timingSafeEqual, X509Certificate } from "node:crypto";

export function overviewAccess({ DASHBOARD_CLIENT_SHA256: pin, DASHBOARD_ALLOWED_IPS: list, DASHBOARD_GATEWAY_KEY: key }) {
  if (!pin && !list?.trim()) return () => false;
  if (pin && (list?.trim() || !/^[a-f0-9]{64}$/i.test(pin)))
    throw Error("ใช้ DASHBOARD_CLIENT_SHA256 แบบ hex 64 ตัวเพียงอย่างเดียว ห้ามเปิด IP พร้อมกัน");
  const allowed = new Set(pin ? [] : list.split(",").map(s => s.trim()));
  for (const ip of allowed) {
    if (!isIPv4(ip) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip))
      throw Error("DASHBOARD_ALLOWED_IPS ต้องเป็น IPv4 ภายในทีละเครื่อง คั่นด้วยจุลภาค");
  }
  if (!/^[a-f0-9]{48}$/.test(key ?? "")) throw Error("ตรวจ DASHBOARD_GATEWAY_KEY ด้วย python3 setup.py");
  const expected = Buffer.from(key);
  return headers => {
    const proof = Buffer.from(headers["x-nyflow-overview"] ?? "");
    if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) return false;
    if (!pin) return allowed.has(headers["x-nyflow-source"]);
    if (!headers["x-nyflow-client"]) return false;
    try {
      const cert = new X509Certificate(Buffer.from(headers["x-nyflow-client"], "base64"));
      const now = Date.now();
      return !cert.ca && cert.fingerprint256.replaceAll(":", "").toLowerCase() === pin.toLowerCase()
        && Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo);
    } catch {
      return false;
    }
  };
}

// Project only the already protected totals. Never rebuild a suppressed total from its parts.
const count = n => Number.isSafeInteger(n) && (n === 0 || n === FEW || (n >= 5 && n < 1e6)) ? n : null;
export function overview(report, status, demo, origin) {
  const at = /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(status.fetchedAt) ? status.fetchedAt : null;
  if (!report || !at) return { demo, state: "waiting" };
  if (report.from !== status.now.slice(0, 10) || report.balanced === false || status.error || status.stopped)
    return { demo, state: "paused", at };
  const used = count(report.ward?.used);
  const beds = report.ward?.rows.reduce((n, row) => n + (row[2] ?? 0), 0);
  return {
    demo, at, rounded: report.rounded === true, state: status.stale ? "stale" : complete(report) ? "ready" : "partial",
    visits: ["all", "10100", "20100"].map(id => count(report.clin.find(c => c.id === id)?.n)),
    wait: [0, 1, 2, 3, 4].map(i => count(report.wait?.[i])),
    levels: ["1-2", "3", "4", "5", "-"].map(id => count(report.er?.find(row => row[0] === id)?.[1])),
    beds: count(beds) && used !== null ? { used, capacity: beds } : null,
    // นับจาก NYFlow Link คนละวิธีกับ visits ห้ามบวกกัน
    ...(origin?.on && { origin: origin.ok ? { ok: true, opd: count(origin.opd) } : { ok: false } }),
  };
}
