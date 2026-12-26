import type { AlertRule, EventType, ValidatedMetricSnapshot } from "./types.js";
import { bedsLeftText, snapshotText } from "./bedText.js";
import { formatBangkokDateTime, formatBangkokTime, type DailyBriefInput } from "./templates.js";

/** ถ้อยคำสั่งการเป็นร่างให้เจ้าของระบบตัดสิน ยังไม่ผ่านหน่วยงานที่รับข้อความ */
const WORDS: Record<string, { what: string; where: string; ok: string; act: string; limit: string }> = {
  "INS-002": { what: "เตียงใกล้เต็ม", where: "หอผู้ป่วยใน (IPD)", ok: "เตียงว่างขึ้นแล้ว", act: "เช็กเตียงที่จำหน่ายได้วันนี้ และแจ้ง ER ก่อนรับเพิ่ม", limit: "90%" },
  "MON-001": { what: "ข้อมูล HiWin ไม่อัปเดต", where: "ระบบ IT · NYFlow Insight", ok: "ข้อมูล HiWin กลับมาแล้ว", act: "IT ตรวจการเชื่อมต่อ HiWin และฐานสำรอง ระหว่างนี้อย่าใช้เลขบนหน้าจอเป็นค่าปัจจุบัน", limit: "" },
};

function span(fromIso: string, toIso: string): string {
  const m = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  return m < 60 ? `${m} นาที` : `${Math.floor(m / 60)} ชม.${m % 60 ? ` ${m % 60} นาที` : ""}`;
}

/** Returns null for a rule without prototype words, so the caller falls back to the current text. */
export function renderStyled(args: {
  readonly style: "short" | "action";
  readonly rule: AlertRule;
  readonly eventType: EventType;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly openedAtIso: string | null;
  readonly nowIso: string;
}): string | null {
  const w = WORDS[args.rule.id];
  if (!w) return null;
  const { snapshot: s, eventType } = args;
  const bed = s.unit === "%", since = args.openedAtIso ? `ตั้งแต่ ${formatBangkokTime(args.openedAtIso)} น. (${span(args.openedAtIso, args.nowIso)})` : "";
  const dataAt = bed ? `ข้อมูลเวลา ${formatBangkokTime(s.observed_at)} น.` : `ตรวจเวลา ${formatBangkokTime(args.nowIso)} น.`;
  const fact = bed ? snapshotText(s) : "";
  if (eventType === "RECOVERY") {
    return args.style === "short"
      ? [`🟢 ${w.ok} | ${w.where}`, [fact, dataAt].filter(Boolean).join(" · ")].join("\n")
      : [`🟢 ${w.ok}`, `ที่: ${w.where}`, ...(fact ? [`ตอนนี้: ${fact}`] : []), `เตือนไว้${since}`, dataAt, "ไม่ต้องทำอะไรเพิ่ม"].join("\n");
  }
  const head = eventType === "REMINDER" ? `🟠 ยังไม่ปกติ: ${w.what}` : `🔴 ${w.what}`;
  return args.style === "short"
    ? [`${head} | ${w.where}`, [fact, dataAt].filter(Boolean).join(" · "), `ทำต่อ: ${w.act}`].join("\n")
    : [head, `ที่: ${w.where}`, ...(fact ? [`ตอนนี้: ${fact}`] : []), ...(eventType === "REMINDER" ? [`เตือนไว้${since}`] : []), dataAt, `ทำต่อ: ${w.act}`].join("\n");
}

export function renderStyledBrief(b: DailyBriefInput, style: "short" | "action"): string {
  const about = b.rounded ? "ราว " : "";
  const n = (v: number | null): string => v === null ? "ไม่พร้อม" : v === -3 ? "0-4 ราย" : v < 0 ? "น้อยกว่า 5 ราย" : `${v > 0 ? about : ""}${v} ราย`;
  const bedsOk = b.occupiedBeds !== null && b.occupiedBeds >= 0 && b.openBeds !== null && b.openBeds > 0;
  const beds = bedsOk ? bedsLeftText(b.occupiedBeds!, b.openBeds!, b.rounded === true) : "ไม่พร้อม";
  const at = b.fetchedAtLabel?.slice(-5), day = b.fetchedAtLabel?.slice(0, 10), today = new Date(Date.parse(b.generatedAtIso) + 7 * 36e5).toISOString().slice(0, 10);
  const old = b.qualityStatus === "STALE" || b.qualityStatus === "UNAVAILABLE";
  const data = !at ? "ยังไม่มีข้อมูล" : `${old ? "⚠️ ข้อมูลเก่า " : "ข้อมูล"}เวลา ${day !== today ? `${day} ` : ""}${at} น.`;
  const missing = b.missingParts.length > 0 ? [`ขาดข้อมูล: ${b.missingParts.join(", ")}`] : [];
  const act = old ? "ทำต่อ: อย่าใช้เลขนี้เป็นค่าปัจจุบัน ถ้าต้องตัดสินใจให้ถามหน่วยงานโดยตรง" : "ทำต่อ: อ่านเพื่อทราบ ถ้าเตียงใกล้เต็มจะมีข้อความเตือนแยก";
  const [date, time] = formatBangkokDateTime(b.generatedAtIso).split(" ");
  const link = b.dashboardUrl ? [`เปิด NYFlow: ${b.dashboardUrl}`] : [];
  return (style === "short"
    ? [`☀️ สรุปเช้า รพ.น้ำยืน ${time} น.`, `OPD ${n(b.opdCumulative)} · ER ${n(b.erCumulative)}`, `เตียง: ${beds}`, data, ...missing, ...link]
    : [`☀️ สรุปเช้า ${date} ${time} น.`, "ที่: รพ.น้ำยืน", `OPD ตั้งแต่เที่ยงคืน: ${n(b.opdCumulative)}`, `ER ตั้งแต่เที่ยงคืน: ${n(b.erCumulative)}`, `เตียง: ${beds}`, data, ...missing, act, ...link]).join("\n");
}
