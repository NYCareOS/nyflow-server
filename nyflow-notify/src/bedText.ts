import type { ValidatedMetricSnapshot } from "./types.js";

/**
 * How people read the bed count. Insight rounds to the nearest 5, so "80 of 80" may still hide two
 * free beds: the text then says how many can be free at most, never a flat 100%.
 */
export function bedsLeftText(used: number, open: number, rounded: boolean): string {
  const free = open - used;
  if (!rounded) return free <= 0 ? `เต็ม ${open} เตียง (ใช้ ${used})` : `ว่าง ${free} จาก ${open} เตียง (ใช้ ${used})`;
  const most = free + 2; // rounding moves a count by at most 2
  if (most <= 0) return `เต็ม ${open} เตียง`;
  return most <= 4 ? `ว่างไม่เกิน ${most} จาก ${open} เตียง อาจเต็มแล้ว` : `ว่างราว ${free} จาก ${open} เตียง (ใช้ราว ${used})`;
}

/** The value people may see: never `value` when the source gave a rounded one to show. */
export function shownValue(s: ValidatedMetricSnapshot): number | null {
  return s.display_value ?? s.value;
}

export function snapshotText(s: ValidatedMetricSnapshot): string {
  const shown = shownValue(s);
  if (s.value === null || shown === null) return "ไม่พร้อม";
  if (s.metric_key === "bed_occupancy_pct" && s.denominator) return bedsLeftText(Math.round((shown * s.denominator) / 100), s.denominator, s.approx === true);
  return `${shown} ${s.unit}`;
}

/** Drops the exact number before a sample leaves the rule engine (web, API, health). */
export function publicSnapshot(s: ValidatedMetricSnapshot): ValidatedMetricSnapshot {
  if (s.display_value === undefined) return s;
  const { display_value, ...rest } = s;
  return { ...rest, value: s.value === null ? null : display_value };
}
