import type { AlertRule, EventType, ReminderReason, ValidatedMetricSnapshot } from "./types.js";
import { bedsLeftText, shownValue, snapshotText } from "./bedText.js";
import {
  formatBangkokDateTime,
  formatBangkokTime,
  formatThaiDuration,
  formatThaiFetchedAt,
  ruleWordsThai,
  scopeLabelThai,
  type DailyBriefInput,
} from "./templates.js";

function span(fromIso: string, toIso: string): string {
  const m = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  return m < 60 ? `${m} นาที` : `${Math.floor(m / 60)} ชม.${m % 60 ? ` ${m % 60} นาที` : ""}`;
}

/**
 * Opt-in draft "short" and "action" styles (with draft action lines awaiting unit sign-off).
 * Covers all MVP rules using the shared Thai dictionary so no rule falls back to English.
 */
export function renderStyled(args: {
  readonly style: "short" | "action";
  readonly rule: AlertRule;
  readonly eventType: EventType;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly openedAtIso: string | null;
  readonly reminderReason?: ReminderReason | undefined;
  readonly nowIso: string;
}): string {
  const w = ruleWordsThai(args.rule);
  const where = scopeLabelThai(args.rule.scope);
  const { snapshot: s, eventType, reminderReason } = args;
  const shown = shownValue(s);
  const since = args.openedAtIso ? `ตั้งแต่ ${formatBangkokTime(args.openedAtIso)} น. (${span(args.openedAtIso, args.nowIso)})` : "";
  const dataAt = s.unit === "sec" ? `ตรวจเวลา ${formatBangkokTime(args.nowIso)} น.` : `ข้อมูลเวลา ${formatBangkokTime(s.observed_at)} น.`;
  const fact =
    s.unit === "sec" && shown !== null
      ? `ล่าช้า ${formatThaiDuration(shown)}`
      : s.unit === "%" || s.metric_key === "bed_occupancy_pct"
        ? snapshotText(s)
        : shown !== null
          ? snapshotText(s)
          : "";

  if (eventType === "RECOVERY") {
    return args.style === "short"
      ? [`🟢 ${w.recoveryTitle} | ${where}`, [fact, dataAt].filter(Boolean).join(" · ")].join("\n")
      : [`🟢 ${w.recoveryTitle}`, `ที่: ${where}`, ...(fact ? [`ตอนนี้: ${fact}`] : []), `เตือนไว้${since}`, dataAt, "ไม่ต้องทำอะไรเพิ่ม"].join("\n");
  }

  const isWorse = eventType === "REMINDER" && reminderReason === "worse";
  const head = isWorse
    ? `🔴 แย่ลงอีก: ${w.worseTitle}`
    : eventType === "REMINDER"
      ? `🟠 ยังไม่ปกติ: ${w.shortTitle}`
      : args.rule.severity === "CRITICAL"
        ? `🔴 วิกฤต: ${w.shortTitle}`
        : `🟠 ${w.shortTitle}`;

  return args.style === "short"
    ? [`${head} | ${where}`, [fact, dataAt].filter(Boolean).join(" · "), `ทำต่อ: ${w.actionDraft}`].join("\n")
    : [head, `ที่: ${where}`, ...(fact ? [`ตอนนี้: ${fact}`] : []), ...(eventType === "REMINDER" ? [`เตือนไว้${since}`] : []), dataAt, `ทำต่อ: ${w.actionDraft}`].join("\n");
}

export function renderStyledBrief(b: DailyBriefInput, style: "short" | "action"): string {
  const about = b.rounded ? "ราว " : "";
  const n = (v: number | null): string => (v === null ? "ไม่พร้อม" : v === -3 ? "0-4 ราย" : v < 0 ? "น้อยกว่า 5 ราย" : `${v > 0 ? about : ""}${v} ราย`);
  const bedsOk = b.occupiedBeds !== null && b.occupiedBeds >= 0 && b.openBeds !== null && b.openBeds > 0;
  const beds = bedsOk ? bedsLeftText(b.occupiedBeds!, b.openBeds!, b.rounded === true) : "ไม่พร้อม";
  const fetchedThai = formatThaiFetchedAt(b.fetchedAtLabel, b.generatedAtIso);
  const old = b.qualityStatus === "STALE" || b.qualityStatus === "UNAVAILABLE";
  const data = b.fetchedAtLabel ? `${old ? "⚠️ ข้อมูลเก่า " : "ข้อมูล"}เวลา ${fetchedThai}` : "ยังไม่มีข้อมูล";
  const missing = b.missingParts.length > 0 ? [`ขาดข้อมูล: ${b.missingParts.join(", ")}`] : [];
  const act = old ? "ทำต่อ: อย่าใช้เลขนี้เป็นค่าปัจจุบัน ถ้าต้องตัดสินใจให้ถามหน่วยงานโดยตรง" : "ทำต่อ: อ่านเพื่อทราบ ถ้าเตียงใกล้เต็มจะมีข้อความเตือนแยก";
  const [date = "", time = ""] = formatBangkokDateTime(b.generatedAtIso).split(" ");
  return (style === "short"
    ? [old ? `⚠️ ข้อมูลเก่า | สรุปเช้า รพ.น้ำยืน (${fetchedThai})` : `☀️ สรุปเช้า รพ.น้ำยืน ${time} น.`, `เตียง: ${beds}`, `OPD ${n(b.opdCumulative)} · ER ${n(b.erCumulative)}`, data, ...missing]
    : [old ? `⚠️ ข้อมูลเก่า | สรุปเช้า ${date} ${time} น.` : `☀️ สรุปเช้า ${date} ${time} น.`, "ที่: รพ.น้ำยืน", `OPD ตั้งแต่เที่ยงคืน: ${n(b.opdCumulative)}`, `ER ตั้งแต่เที่ยงคืน: ${n(b.erCumulative)}`, `เตียง: ${beds}`, data, ...missing, act]).join("\n");
}
