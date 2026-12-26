import type {
  AlertRule,
  Comparator,
  EventType,
  LineFlexComponent,
  LineFlexMessage,
  QualityStatus,
  ReminderReason,
  ValidatedMetricSnapshot,
} from "./types.js";
import { validateOutboundPayload } from "./privacy.js";
import { bedsLeftText, shownValue, snapshotText } from "./bedText.js";
import type { NotifyPolicy } from "./policy.js";
import { renderStyled, renderStyledBrief } from "./textStyles.js";

const THAI_TIMEZONE = "Asia/Bangkok";

export function formatBangkokDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: THAI_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const buddhistYear = Number(get("year")) + 543;
  return `${get("day")}/${get("month")}/${buddhistYear} ${get("hour")}:${get("minute")}`;
}

export function formatBangkokTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: THAI_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("hour")}:${get("minute")}`;
}

export function getBangkokDateKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: THAI_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function getBangkokHourMinute(iso: string): { readonly hour: number; readonly minute: number } {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: THAI_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  return { hour: get("hour"), minute: get("minute") };
}

export function formatThaiDuration(sec: number): string {
  const safe = Math.max(0, Math.round(sec));
  if (safe < 60) return `${safe} วินาที`;
  if (safe < 300 && safe % 60 !== 0) {
    return `${Math.floor(safe / 60)} นาที ${safe % 60} วินาที`;
  }
  const m = Math.round(safe / 60);
  if (m < 60) return `${m} นาที`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h} ชม. ${rem} นาที` : `${h} ชม.`;
}

/** Converts "YYYY-MM-DD HH:mm" (CE) to Bangkok time-only (same day) or Buddhist Era date+time. */
export function formatThaiFetchedAt(label: string | null, generatedAtIso: string): string {
  if (!label) return "ไม่พร้อม";
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(label.trim());
  if (!m) return label;
  const [, y, mo, d, hm] = m;
  if (`${y}-${mo}-${d}` === getBangkokDateKey(generatedAtIso)) return `${hm} น.`;
  return `${d}/${mo}/${Number(y) + 543} ${hm} น.`;
}

export function shortIncidentRef(incidentId: string): string {
  return `#${incidentId.length > 8 ? incidentId.slice(-8) : incidentId}`;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter("th", { granularity: "grapheme" });

/** Trims text to LINE's altText limit (<= 400 UTF-16 code units) on a Thai grapheme boundary. */
export function trimAltText(text: string, maxUnits = 400): string {
  const flat = text.replace(/\s*\n+\s*/g, " · ").trim();
  if (flat.length <= maxUnits) return flat;
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(flat)) {
    if (out.length + segment.length + 1 > maxUnits) break;
    out += segment;
  }
  return `${out}…`;
}

function qualityLabelThai(status: QualityStatus): string {
  switch (status) {
    case "VALID":
      return "ครบตามเกณฑ์";
    case "PARTIAL":
      return "ข้อมูลบางส่วน";
    case "STALE":
      return "ข้อมูลล่าช้า";
    case "INVALID":
      return "ข้อมูลไม่ผ่านเกณฑ์";
    case "UNAVAILABLE":
      return "ข้อมูลไม่พร้อม";
  }
}

function formatCount(value: number | null, rounded?: boolean): string {
  if (value === null) return "ไม่พร้อม";
  if (value === -3) return "0-4 ราย";
  if (value < 0) return "< 5 ราย (ซ่อนตามนโยบาย)";
  return `${rounded && value > 0 ? "ราว " : ""}${value} ราย`;
}

export interface RuleWordsThai {
  readonly shortTitle: string;
  readonly worseTitle: string;
  readonly recoveryTitle: string;
  /** Draft action wording only for opt-in "short"/"action" styles; omitted from default P2. */
  readonly actionDraft: string;
}

export const RULE_WORDS_THAI: Readonly<Record<string, RuleWordsThai>> = {
  "INS-002": {
    shortTitle: "เตียงใกล้เต็ม",
    worseTitle: "เตียงหนาแน่นขึ้นอีก",
    recoveryTitle: "เตียงกลับสู่เกณฑ์ปกติ",
    actionDraft: "เช็กเตียงที่จำหน่ายได้วันนี้ และแจ้ง ER ก่อนรับเพิ่ม",
  },
  "JRN-001": {
    shortTitle: "คิวรอตรวจหนาแน่น",
    worseTitle: "ผู้ป่วยรอตรวจเพิ่มขึ้นอีก",
    recoveryTitle: "คิวรอตรวจกลับสู่ปกติ",
    actionDraft: "ตรวจจุดคอขวดห้องตรวจและเปิดช่องเสริมตามแผน",
  },
  "JRN-002": {
    shortTitle: "ผู้ป่วยรอนานเกิน ESI",
    worseTitle: "ผู้ป่วยรอนานเกิน ESI เพิ่มขึ้น",
    recoveryTitle: "ไม่พบผู้ป่วยรอนานเกินเกณฑ์ ESI",
    actionDraft: "ประเมินคิวคัดแยกฉุกเฉินและเร่งพบแพทย์ทันที",
  },
  "MON-001": {
    shortTitle: "ข้อมูล HiWin ล่าช้า",
    worseTitle: "ข้อมูล HiWin ยังไม่อัปเดต",
    recoveryTitle: "ข้อมูล HiWin กลับมาอัปเดตแล้ว",
    actionDraft: "IT ตรวจการเชื่อมต่อ HiWin และฐานสำรอง ระหว่างนี้อย่าใช้เลขบนหน้าจอเป็นค่าปัจจุบัน",
  },
};

const DEFAULT_RULE_NAMES: Readonly<Record<string, readonly string[]>> = {
  "INS-002": ["Bed Occupancy >= 90%", "เตียงใกล้เต็ม"],
  "JRN-001": ["OPD Waiting Count > 40", "คิวรอตรวจหนาแน่น"],
  "JRN-002": ["ER Overdue Count by ESI >= 1", "ER Overdue by ESI >= 1", "ผู้ป่วยรอนานเกิน ESI"],
  "MON-001": [
    "Device Heartbeat Offline (90s) or Data Stale",
    "Device Offline 90s or Source Stale",
    "Device Offline 90s",
    "ข้อมูล HiWin ล่าช้า",
    "ข้อมูล HiWin ไม่อัปเดต",
  ],
};

export function ruleWordsThai(rule: Pick<AlertRule, "id" | "name">): RuleWordsThai {
  const known = RULE_WORDS_THAI[rule.id];
  const trimmed = rule.name.trim();
  const defaults = DEFAULT_RULE_NAMES[rule.id];
  if (known && (!trimmed || (defaults !== undefined && defaults.includes(trimmed)))) {
    return known;
  }
  const title = trimmed || rule.id;
  return {
    shortTitle: title,
    worseTitle: `${title} แย่ลง`,
    recoveryTitle: `${title} กลับสู่เกณฑ์ปกติ`,
    actionDraft: known?.actionDraft ?? "ตรวจสอบสถานการณ์หน้างาน",
  };
}

export interface DailyBriefInput {
  readonly generatedAtIso: string;
  readonly opdCumulative: number | null;
  readonly erCumulative: number | null;
  readonly occupiedBeds: number | null;
  /** Counts are rounded to the nearest 5 at the source, so the text says "ราว". */
  readonly rounded?: boolean | undefined;
  readonly openBeds: number | null;
  readonly fetchedAtLabel: string | null;
  readonly qualityStatus: QualityStatus;
  readonly missingParts: readonly string[];
  /** Kept on input for compatibility; omitted from mobile LINE messages (LAN-only URL). */
  readonly dashboardUrl?: string | undefined;
}

/**
 * Daily Hospital Brief (P2 default plain text, also used as MOPH Flex fallback).
 * Never substitutes 0 for missing or suppressed (<5) counts, warns before numbers when stale.
 */
export function renderDailyBrief(input: DailyBriefInput, style: NotifyPolicy["textStyle"] = "current"): string {
  if (style !== "current") return renderStyledBrief(input, style);
  const old = input.qualityStatus === "STALE" || input.qualityStatus === "UNAVAILABLE";
  const partial = input.qualityStatus === "PARTIAL";
  const bedsKnown =
    input.occupiedBeds !== null && input.occupiedBeds >= 0 && input.openBeds !== null && input.openBeds > 0;
  const bedLine = bedsKnown
    ? `เตียง: ${bedsLeftText(input.occupiedBeds!, input.openBeds!, input.rounded === true)}`
    : "เตียง: ข้อมูลไม่พร้อม (ไม่แสดงค่า 0 แทน)";
  const fetchedThai = formatThaiFetchedAt(input.fetchedAtLabel, input.generatedAtIso);
  const [date = "", time = ""] = formatBangkokDateTime(input.generatedAtIso).split(" ");
  const opdStr = formatCount(input.opdCumulative, input.rounded);
  const erStr = formatCount(input.erCumulative, input.rounded);

  const head = old
    ? `◷ ข้อมูลเก่า · สรุปเช้า รพ.น้ำยืน (${fetchedThai})`
    : partial
      ? `◷ ข้อมูลบางส่วน · สรุปเช้า รพ.น้ำยืน ${time} น.`
      : `☀ สรุปเช้า รพ.น้ำยืน ${time} น. (${date})`;

  const lines = [
    head,
    ...(old ? ["คำเตือน: ข้อมูลล่าช้า ยังไม่ควรใช้ตัวเลขนี้เป็นค่าปัจจุบัน"] : []),
    bedLine,
    `OPD สะสม: ${opdStr} · ER สะสม: ${erStr}`,
    ...(input.missingParts.length > 0 ? [`ขาดข้อมูล: ${input.missingParts.join(", ")}`] : []),
    `ข้อมูลเวลา ${fetchedThai}`,
  ];
  return lines.join("\n");
}

/**
 * Daily Hospital Brief as a MOPH-proven LINE Flex bubble (P2).
 * Uses only properties verified on the hospital MOPH Notify gateway and WCAG AA colors.
 */
export function renderDailyBriefFlex(input: DailyBriefInput): LineFlexMessage {
  const old = input.qualityStatus === "STALE" || input.qualityStatus === "UNAVAILABLE";
  const partial = input.qualityStatus === "PARTIAL";
  const bedsKnown =
    input.occupiedBeds !== null && input.occupiedBeds >= 0 && input.openBeds !== null && input.openBeds > 0;
  const bedText = bedsKnown
    ? bedsLeftText(input.occupiedBeds!, input.openBeds!, input.rounded === true)
    : "ข้อมูลไม่พร้อม";
  const fetchedThai = formatThaiFetchedAt(input.fetchedAtLabel, input.generatedAtIso);
  const [date = "", time = ""] = formatBangkokDateTime(input.generatedAtIso).split(" ");
  const opdStr = formatCount(input.opdCumulative, input.rounded);
  const erStr = formatCount(input.erCumulative, input.rounded);

  const altText = old
    ? `◷ ข้อมูลเก่า · สรุปเช้า รพ.น้ำยืน (${fetchedThai}) · อย่าใช้เป็นค่าปัจจุบัน`
    : partial
      ? `◷ ข้อมูลบางส่วน · สรุปเช้า รพ.น้ำยืน ${time} น. · เตียง: ${bedText}`
      : `☀ สรุปเช้า รพ.น้ำยืน ${time} น. · เตียง: ${bedText}`;

  const headerBg = old || partial ? "#E2E8F0" : "#0F766E";
  const headerFg = old || partial ? "#0F172A" : "#FFFFFF";
  const headerSubFg = old || partial ? "#334155" : "#E6FFFA";

  const bodyContents: LineFlexComponent[] = [
    ...(old
      ? [
          {
            type: "text" as const,
            text: "คำเตือน: ข้อมูลล่าช้า อย่าใช้เลขนี้เป็นค่าปัจจุบัน",
            size: "xs" as const,
            weight: "bold" as const,
            color: "#991B1B",
            wrap: true,
          },
        ]
      : []),
    {
      type: "text",
      text: bedsKnown ? bedText : "เตียง: ข้อมูลไม่พร้อม",
      size: "md",
      weight: "bold",
      color: "#0F172A",
      wrap: true,
    },
    { type: "separator", margin: "sm" },
    {
      type: "box",
      layout: "horizontal",
      contents: [
        { type: "text", text: "OPD สะสม", size: "sm", color: "#475569", flex: 3 },
        { type: "text", text: opdStr, size: "sm", weight: "bold", align: "end", color: "#0F172A", flex: 4, wrap: true },
      ],
    },
    {
      type: "box",
      layout: "horizontal",
      contents: [
        { type: "text", text: "ER สะสม", size: "sm", color: "#475569", flex: 3 },
        { type: "text", text: erStr, size: "sm", weight: "bold", align: "end", color: "#0F172A", flex: 4, wrap: true },
      ],
    },
    ...(input.missingParts.length > 0
      ? [
          {
            type: "box" as const,
            layout: "horizontal" as const,
            contents: [
              { type: "text" as const, text: "ขาดข้อมูล", size: "xs" as const, color: "#92400E", flex: 3 },
              {
                type: "text" as const,
                text: input.missingParts.join(", "),
                size: "xs" as const,
                weight: "bold" as const,
                align: "end" as const,
                color: "#92400E",
                flex: 4,
                wrap: true,
              },
            ],
          },
        ]
      : []),
    {
      type: "text",
      text: `อัปเดตจากระบบเวลา ${fetchedThai}`,
      size: "xs",
      color: "#475569",
      margin: "sm",
      wrap: true,
    },
  ];

  return {
    type: "flex",
    altText: trimAltText(altText),
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: headerBg,
        contents: [
          {
            type: "text",
            text: old
              ? `◷ สรุปเช้า · ข้อมูลเก่า (${fetchedThai})`
              : partial
                ? "◷ สรุปเช้า · ข้อมูลบางส่วน"
                : "☀ สรุปเช้า รพ.น้ำยืน",
            color: headerFg,
            size: "sm",
            weight: "bold",
            wrap: true,
          },
          {
            type: "text",
            text: `ทั้ง รพ. · ${date} เวลา ${time} น.`,
            color: headerSubFg,
            size: "xs",
            wrap: true,
          },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: bodyContents,
      },
    },
  };
}

function comparatorSymbol(comp: Comparator): string {
  switch (comp) {
    case "GT":
      return ">";
    case "GTE":
      return ">=";
    case "LT":
      return "<";
    case "LTE":
      return "<=";
    case "EQ":
      return "=";
    case "SCHEDULE":
      return "schedule";
  }
}

function thresholdBreached(comp: Comparator, value: number, threshold: number): boolean {
  switch (comp) {
    case "GT":
      return value > threshold;
    case "GTE":
      return value >= threshold;
    case "LT":
      return value < threshold;
    case "LTE":
      return value <= threshold;
    case "EQ":
      return value === threshold;
    case "SCHEDULE":
      return false;
  }
}

const SCOPE_LABELS_THAI: Readonly<Record<string, string>> = {
  IPD: "หอผู้ป่วยใน (IPD)",
  ER: "ห้องฉุกเฉิน (ER)",
  OPD: "ผู้ป่วยนอก (OPD)",
  INFRA: "ระบบ IT",
  HOSPITAL: "ทั้ง รพ.",
};

/** Standard Thai unit label shared across LINE messages, Alert Strip, Console, and LIFF ack page. */
export function scopeLabelThai(scope: string): string {
  return SCOPE_LABELS_THAI[scope] ?? scope;
}

interface MetricDisplay {
  readonly hero: string;
  readonly sub: string | null;
  readonly plainLine: string;
}

/**
 * Formats the metric value using ONLY the public/rounded value (never leaking exact counts),
 * clarifying when rounding makes an alarmed bed count look below the rule threshold.
 */
function formatAlertMetric(rule: AlertRule, snap: ValidatedMetricSnapshot): MetricDisplay {
  const shown = shownValue(snap);
  if (snap.metric_key === "bed_occupancy_pct" && snap.denominator && snap.denominator > 0) {
    if (snap.value === null || shown === null) {
      return { hero: "ข้อมูลเตียงไม่พร้อม", sub: null, plainLine: "ข้อมูลเตียงไม่พร้อม" };
    }
    const usedRounded = Math.round((shown * snap.denominator) / 100);
    const free = snap.denominator - usedRounded;
    const approx = snap.approx === true;
    const most = free + 2;
    const baseText = snapshotText(snap);
    const cmp = comparatorSymbol(rule.comparator);
    const thrStr = rule.threshold !== null ? `${cmp} ${rule.threshold}%` : "";
    const paradox =
      approx &&
      rule.threshold !== null &&
      thresholdBreached(rule.comparator, snap.value, rule.threshold) &&
      !thresholdBreached(rule.comparator, shown, rule.threshold);

    const hero = approx
      ? most <= 0
        ? `เต็ม ${snap.denominator} เตียง`
        : most <= 4
          ? `ว่างไม่เกิน ${most} / ${snap.denominator} เตียง`
          : `ว่างราว ${free} / ${snap.denominator} เตียง`
      : free <= 0
        ? `เต็ม ${snap.denominator} เตียง`
        : `ว่าง ${free} / ${snap.denominator} เตียง`;

    const sub = paradox
      ? `ใช้ราว ${usedRounded} เตียง · ข้อมูลจริงถึงเกณฑ์ ${thrStr} (แสดงเลขปัดตามนโยบาย)`
      : approx && most > 0 && most <= 4
        ? `อาจเต็มแล้ว · ใช้ราว ${usedRounded} จาก ${snap.denominator} เตียง${thrStr ? ` (เกณฑ์ ${thrStr})` : ""}`
        : `ใช้${approx ? "ราว " : ""}${usedRounded} จาก ${snap.denominator} เตียง${thrStr ? ` (เกณฑ์ ${thrStr})` : ""}`;

    const plainLine = paradox
      ? `${baseText} (ข้อมูลจริงถึงเกณฑ์ ${thrStr} · แสดงเลขปัด)`
      : `${baseText}${thrStr ? ` (เกณฑ์ ${thrStr})` : ""}`;
    return { hero, sub, plainLine };
  }

  if (snap.unit === "sec" && shown !== null) {
    const dur = formatThaiDuration(shown);
    const thr = rule.threshold !== null ? formatThaiDuration(rule.threshold) : "";
    const cmp = comparatorSymbol(rule.comparator);
    return {
      hero: `ล่าช้า ${dur}`,
      sub: thr ? `เกินเกณฑ์ ${thr}` : null,
      plainLine: thr ? `ล่าช้า ${dur} (เกณฑ์ ${cmp} ${thr})` : `ล่าช้า ${dur}`,
    };
  }

  const unitLabel = snap.unit === "percent" ? "%" : snap.unit;
  const valText = shown === null ? "ไม่พร้อม" : snap.unit === "percent" ? `${shown}%` : snapshotText(snap);
  const thr =
    rule.threshold !== null
      ? `เกณฑ์ ${comparatorSymbol(rule.comparator)} ${rule.threshold}${unitLabel === "%" ? "%" : ` ${unitLabel}`}`
      : null;
  return { hero: valText, sub: thr, plainLine: thr ? `${valText} (${thr})` : valText };
}

export interface RenderAlertArgs {
  readonly rule: AlertRule;
  readonly incidentId: string;
  readonly eventType: EventType;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly openedAtIso?: string | null | undefined;
  readonly reminderReason?: ReminderReason | undefined;
  readonly acknowledged?: boolean | undefined;
  /** Kept on input for compatibility; omitted from mobile LINE messages (LAN-only URL). */
  readonly dashboardUrl?: string | undefined;
  readonly style?: NotifyPolicy["textStyle"] | undefined;
  readonly nowIso?: string | undefined;
}

interface AlertParts {
  readonly unit: string;
  readonly words: RuleWordsThai;
  readonly metric: MetricDisplay;
  readonly ref: string;
  readonly isWorse: boolean;
  readonly isEscalated: boolean;
  readonly isCrit: boolean;
  readonly isRem: boolean;
  readonly isHighUrgency: boolean;
  readonly badgeTitle: string;
  readonly plainHead: string;
  readonly altText: string;
  readonly statusText: string;
  readonly qualityWarn: string | null;
}

function buildAlertParts(args: RenderAlertArgs): AlertParts {
  const { rule, incidentId, eventType, snapshot, reminderReason, acknowledged } = args;
  const words = ruleWordsThai(rule);
  const unit = scopeLabelThai(rule.scope);
  const metric = formatAlertMetric(rule, snapshot);
  const ref = shortIncidentRef(incidentId);
  const timeStr = `${formatBangkokTime(snapshot.observed_at)} น.`;

  const isWorse = eventType === "REMINDER" && reminderReason === "worse";
  const isEscalated = eventType === "ESCALATED";
  const isCrit = rule.severity === "CRITICAL";
  const isRem = eventType === "REMINDER" && !isWorse;
  const isHighUrgency = isCrit || isWorse || isEscalated;

  const badgeTitle = isWorse
    ? `▲ แย่ลงอีก · ${words.worseTitle}`
    : isEscalated
      ? `▲ ยกระดับ · ${words.shortTitle}`
      : isCrit
        ? `▲ วิกฤต · ${words.shortTitle}`
        : isRem
          ? `◆ เตือนซ้ำ · ${words.shortTitle}`
          : `◆ เฝ้าระวัง · ${words.shortTitle}`;

  // Unit + what appear inside the first 35 graphemes for chat-list & lock-screen scanning
  const plainHead = isWorse
    ? `▲ แย่ลงอีก · ${unit} · ${words.worseTitle}`
    : isEscalated
      ? `▲ ยกระดับ · ${unit} · ${words.shortTitle}`
      : isCrit
        ? `▲ วิกฤต · ${unit} · ${words.shortTitle}`
        : isRem
          ? `◆ เตือนซ้ำ · ${unit} · ${words.shortTitle}`
          : `◆ ${words.shortTitle} · ${unit}`;

  const altText = isWorse
    ? acknowledged
      ? `▲ แย่ลงอีก · ${unit} · ${metric.hero} · แจ้งเพิ่มแม้รับทราบแล้ว (${timeStr})`
      : `▲ แย่ลงอีก · ${unit} · ${metric.hero} (${timeStr})`
    : isEscalated
      ? `▲ ยกระดับ · ${unit} · ${words.shortTitle} · ${metric.hero} (${timeStr})`
      : isCrit
        ? `▲ วิกฤต · ${unit} · ${words.shortTitle} ${metric.hero} (${timeStr})`
        : isRem
          ? `◆ เตือนซ้ำ · ${unit} · ${words.shortTitle} · ${metric.hero} (${timeStr})`
          : `◆ ${words.shortTitle} · ${unit} · ${metric.hero} (${timeStr})`;

  const statusText = isWorse
    ? acknowledged
      ? "แย่ลงจากรอบก่อน (แจ้งเพิ่มแม้รับทราบแล้ว)"
      : "แย่ลงจากรอบก่อน · ยังไม่มีผู้รับทราบ"
    : isEscalated
      ? "ยกระดับการแจ้งเตือน"
      : isRem
        ? "ยังไม่ปกติ · ยังไม่มีผู้รับทราบ"
        : rule.persistence_sec > 0
          ? `เกินเกณฑ์ต่อเนื่อง ${formatThaiDuration(rule.persistence_sec)}`
          : "ตรวจพบทันที";

  const qualityWarn =
    snapshot.quality_status !== "VALID"
      ? `คำเตือน: ${qualityLabelThai(snapshot.quality_status)} ยังไม่ควรใช้เลขนี้เป็นค่าปัจจุบัน`
      : null;

  return {
    unit,
    words,
    metric,
    ref,
    isWorse,
    isEscalated,
    isCrit,
    isRem,
    isHighUrgency,
    badgeTitle,
    plainHead,
    altText,
    statusText,
    qualityWarn,
  };
}

/**
 * Operational alert and RECOVERY plain-text template (P2 default, also used as MOPH Flex fallback).
 */
export function renderAlertMessage(args: RenderAlertArgs): string {
  if (args.style && args.style !== "current") {
    const styled = renderStyled({
      ...args,
      style: args.style,
      openedAtIso: args.openedAtIso ?? null,
      nowIso: args.nowIso ?? args.snapshot.observed_at,
    });
    if (styled) return styled;
  }

  const { eventType, snapshot, openedAtIso } = args;
  const p = buildAlertParts(args);

  if (eventType === "RECOVERY") {
    return [
      `✓ ปกติแล้ว · ${p.unit} · ${p.words.recoveryTitle}`,
      `ล่าสุด: ${p.metric.plainLine}`,
      `เริ่ม ${openedAtIso ? formatBangkokTime(openedAtIso) : "-"} น. · ปิด ${formatBangkokTime(snapshot.observed_at)} น. · ${p.ref}`,
    ].join("\n");
  }

  return [
    p.plainHead,
    ...(p.qualityWarn ? [p.qualityWarn] : []),
    `ตอนนี้: ${p.metric.plainLine}`,
    `สถานะ: ${p.statusText}`,
    `ข้อมูลเวลา ${formatBangkokTime(snapshot.observed_at)} น. · อ้างอิง ${p.ref}`,
  ].join("\n");
}

/**
 * Operational alert as a MOPH-proven LINE Flex bubble (P2).
 * Returns null for RECOVERY (sent as compact plain text per Decision #4).
 */
export function renderAlertFlex(args: RenderAlertArgs): LineFlexMessage | null {
  if (args.eventType === "RECOVERY") return null;

  const { snapshot } = args;
  const p = buildAlertParts(args);

  // Grayscale-safe WCAG AA palette: dark crimson (L ~ 54) vs soft amber (L ~ 242), delta = 188/255
  const headerBg = p.isHighUrgency ? "#991B1B" : "#FEF3C7";
  const headerFg = p.isHighUrgency ? "#FFFFFF" : "#78350F";
  const headerSubFg = p.isHighUrgency ? "#FEE2E2" : "#92400E";

  const timeNote =
    snapshot.quality_status === "VALID"
      ? `${formatBangkokTime(snapshot.observed_at)} น. (ครบเกณฑ์)`
      : `${formatBangkokTime(snapshot.observed_at)} น. (${qualityLabelThai(snapshot.quality_status)})`;

  const bodyContents: LineFlexComponent[] = [
    ...(p.qualityWarn
      ? [
          {
            type: "text" as const,
            text: p.qualityWarn,
            size: "xs" as const,
            weight: "bold" as const,
            color: "#991B1B",
            wrap: true,
          },
        ]
      : []),
    {
      type: "text",
      text: p.metric.hero,
      size: "lg",
      weight: "bold",
      color: p.isHighUrgency ? "#991B1B" : "#0F172A",
      wrap: true,
    },
    ...(p.metric.sub
      ? [
          {
            type: "text" as const,
            text: p.metric.sub,
            size: "xs" as const,
            color: "#334155",
            wrap: true,
          },
        ]
      : []),
    { type: "separator", margin: "sm" },
    {
      type: "box",
      layout: "horizontal",
      contents: [
        { type: "text", text: "สถานะ", size: "xs", color: "#475569", flex: 2 },
        {
          type: "text",
          text: p.statusText,
          size: "xs",
          weight: "bold",
          align: "end",
          color: p.isWorse || p.isEscalated ? "#991B1B" : "#0F172A",
          flex: 4,
          wrap: true,
        },
      ],
    },
    {
      type: "box",
      layout: "horizontal",
      contents: [
        { type: "text", text: "ข้อมูลเวลา", size: "xs", color: "#475569", flex: 2 },
        { type: "text", text: timeNote, size: "xs", align: "end", color: "#0F172A", flex: 4, wrap: true },
      ],
    },
  ];

  return {
    type: "flex",
    altText: trimAltText(p.altText),
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: headerBg,
        contents: [
          { type: "text", text: p.badgeTitle, color: headerFg, size: "sm", weight: "bold", wrap: true },
          { type: "text", text: `${p.unit} · ${p.ref}`, color: headerSubFg, size: "xs", wrap: true },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: bodyContents,
      },
    },
  };
}

export type TemplateRenderResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

/**
 * PRD Section 9 & 14: Renders a custom template strictly against its allowed_variables list
 * and rejects any resulting text that trips the PHI/UID privacy gate.
 */
export function renderCustomTemplate(args: {
  readonly body: string;
  readonly allowedVariables: readonly string[];
  readonly variables: Readonly<Record<string, string | number>>;
}): TemplateRenderResult {
  const allowed = new Set(args.allowedVariables);
  const matches = [...args.body.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)];

  for (const m of matches) {
    const key = m[1];
    if (!key || !allowed.has(key)) {
      return { ok: false, reason: `variable_not_allowed:${key ?? "unknown"}` };
    }
    if (!(key in args.variables)) {
      return { ok: false, reason: `variable_missing:${key}` };
    }
  }

  const rendered = args.body.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) =>
    String(args.variables[key] ?? ""),
  );

  const phi = validateOutboundPayload({
    text: rendered,
    module: "MONITOR",
    severity: "INFO",
    incident_id: "template-check",
    event_type: "OPENED",
    dry_run: true,
  });
  if (!phi.ok) {
    return { ok: false, reason: phi.reason };
  }
  return { ok: true, text: rendered };
}
