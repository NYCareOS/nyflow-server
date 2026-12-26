import type {
  AlertRule,
  EventType,
  QualityStatus,
  ValidatedMetricSnapshot,
} from "./types.js";
import { validateOutboundPayload } from "./privacy.js";
import { bedsLeftText, snapshotText } from "./bedText.js";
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

function qualityLabelThai(status: QualityStatus): string {
  switch (status) {
    case "VALID":
      return "ครบตามเกณฑ์";
    case "PARTIAL":
      return "บางส่วน (PARTIAL)";
    case "STALE":
      return "ข้อมูลล่าช้า (STALE)";
    case "INVALID":
      return "ข้อมูลไม่ผ่านเกณฑ์ (INVALID)";
    case "UNAVAILABLE":
      return "ข้อมูลไม่พร้อม (UNAVAILABLE)";
  }
}

function formatCount(value: number | null): string {
  if (value === null) return "ไม่พร้อม";
  if (value === -3) return "0-4 ราย";
  if (value < 0) return "< 5 (ซ่อนตามนโยบาย)";
  return `${value} ราย`;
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
  readonly dashboardUrl?: string | undefined;
}

/**
 * PRD Section 5 & 8: Daily Hospital Brief (plain-text baseline).
 * Never substitutes 0 for missing or suppressed (<5) counts.
 */
export function renderDailyBrief(input: DailyBriefInput, style: NotifyPolicy["textStyle"] = "current"): string {
  if (style !== "current") return renderStyledBrief(input, style);
  const about = input.rounded ? "ราว " : "";
  const count = (n: number | null): string => (n !== null && n > 0 ? about : "") + formatCount(n);
  const bedsKnown = input.occupiedBeds !== null && input.occupiedBeds >= 0 && input.openBeds !== null && input.openBeds > 0;
  const bedLine = bedsKnown
    ? `เตียง: ${bedsLeftText(input.occupiedBeds!, input.openBeds!, input.rounded === true)}`
    : "เตียง: ข้อมูลไม่พร้อม (ไม่แสดงค่า 0 แทน)";

  const lines = [
    "[NYFlow Insight | DAILY BRIEF]",
    `รพ.น้ำยืน ${formatBangkokDateTime(input.generatedAtIso)}`,
    `OPD สะสม: ${count(input.opdCumulative)} | ER สะสม: ${count(input.erCumulative)}`,
    bedLine,
    `ข้อมูลล่าสุด: ${input.fetchedAtLabel ?? "ไม่พร้อม"} | คุณภาพ: ${qualityLabelThai(input.qualityStatus)}`,
  ];

  if (input.missingParts.length > 0) {
    lines.push(`ส่วนข้อมูลที่ขาด: ${input.missingParts.join(", ")}`);
  }
  if (input.dashboardUrl) {
    lines.push(`เปิด NYFlow: ${input.dashboardUrl}`);
  }
  return lines.join("\n");
}

function comparatorSymbol(comp: AlertRule["comparator"]): string {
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

/**
 * PRD Section 8: Plain-text operational alert and RECOVERY templates.
 */
export function renderAlertMessage(args: {
  readonly rule: AlertRule;
  readonly incidentId: string;
  readonly eventType: EventType;
  readonly snapshot: ValidatedMetricSnapshot;
  readonly openedAtIso?: string | null | undefined;
  readonly dashboardUrl?: string | undefined;
  readonly style?: NotifyPolicy["textStyle"] | undefined;
  readonly nowIso?: string | undefined;
}): string {
  if (args.style && args.style !== "current") {
    const styled = renderStyled({ ...args, style: args.style, openedAtIso: args.openedAtIso ?? null, nowIso: args.nowIso ?? args.snapshot.observed_at });
    if (styled) return styled;
  }
  const { rule, incidentId, eventType, snapshot, openedAtIso, dashboardUrl } = args;
  const moduleLabel =
    rule.module === "INSIGHT"
      ? "Insight"
      : rule.module === "JOURNEY"
        ? "Journey"
        : "Monitor";

  const valueText = snapshotText(snapshot);
  const unitLabel = scopeLabelThai(rule.scope);

  if (eventType === "RECOVERY") {
    const lines = [
      `[NYFlow ${moduleLabel} | RECOVERY]`,
      `${rule.name} · ${unitLabel} กลับเข้าสู่เกณฑ์ปกติ`,
      `เวลาเริ่ม: ${openedAtIso ? formatBangkokTime(openedAtIso) : "-"} | ปิดเหตุการณ์: ${formatBangkokTime(snapshot.observed_at)}`,
      `ค่าล่าสุด: ${valueText} | คุณภาพ: ${qualityLabelThai(snapshot.quality_status)}`,
      `Incident: ${incidentId}`,
    ];
    if (dashboardUrl) lines.push(`ดู Dashboard: ${dashboardUrl}`);
    return lines.join("\n");
  }

  const badge =
    eventType === "REMINDER"
      ? `${rule.severity} | REMINDER`
      : eventType === "ESCALATED"
        ? `${rule.severity} | ESCALATED`
        : rule.severity;

  const thresholdText =
    rule.threshold !== null
      ? ` | เกณฑ์ ${comparatorSymbol(rule.comparator)} ${rule.threshold} ${snapshot.unit}`
      : "";

  const lines = [
    `[NYFlow ${moduleLabel} | ${badge}]`,
    `${rule.name} · ${unitLabel}`,
    `เวลา ${formatBangkokTime(snapshot.observed_at)} | ค่าปัจจุบัน ${valueText}${thresholdText}`,
    rule.persistence_sec > 0
      ? `เกินเกณฑ์ต่อเนื่อง ${Math.round(rule.persistence_sec / 60)} นาที | คุณภาพ: ${qualityLabelThai(snapshot.quality_status)}`
      : `คุณภาพ: ${qualityLabelThai(snapshot.quality_status)}`,
    `Incident: ${incidentId}`,
  ];
  if (dashboardUrl) lines.push(`ดู Dashboard: ${dashboardUrl}`);
  return lines.join("\n");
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
