import {
  ALLOWED_ROUTINE_SOURCES,
  MetricSnapshotInputSchema,
  type QualityStatus,
  type ValidatedMetricSnapshot,
} from "./types.js";
import { DEFAULT_SMALL_CELL_MIN_N, findForbiddenKeys } from "./privacy.js";

export interface QualityGateOptions {
  readonly nowMs: number;
  readonly maxAgeSec: number;
  readonly maxFutureSkewSec?: number;
  readonly minCoverage?: number;
  readonly requirePositiveDenominator?: boolean;
  readonly smallCellMinN?: number;
}

const RESEARCH_SOURCES = new Set(["opd-timer", "nyflow-research", "r2r-db", "nyflow-link"]);

/**
 * FR-01: Data Quality Gate.
 * - Parses external input with Zod at the boundary.
 * - Rejects research sources and any forbidden PHI/UID keys.
 * - Distinguishes VALID, PARTIAL, STALE, INVALID, UNAVAILABLE.
 * - Never substitutes 0 for missing/unavailable values.
 */
export function evaluateDataQuality(
  rawInput: unknown,
  opts: QualityGateOptions,
): ValidatedMetricSnapshot {
  const forbidden = findForbiddenKeys(rawInput, "snapshot");
  if (forbidden) {
    return makeRejectedSnapshot("INVALID", [`forbidden_identifier:${forbidden}`]);
  }

  const parsed = MetricSnapshotInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return makeRejectedSnapshot(
      "INVALID",
      parsed.error.issues.map((i) => `${i.path.join(".") || "root"}:${i.message}`),
    );
  }

  const s = parsed.data;
  const reasons: string[] = [];

  if (RESEARCH_SOURCES.has(s.source)) {
    return {
      metric_key: s.metric_key,
      scope: s.scope,
      window_start: s.window_start,
      window_end: s.window_end,
      observed_at: s.observed_at,
      value: null,
      denominator: s.denominator,
      sample_size: s.sample_size,
      unit: s.unit,
      source: s.source,
      quality_status: "INVALID",
      quality_reasons: ["research_source_prohibited"],
      coverage: s.coverage,
      definition_version: s.definition_version,
    };
  }

  if (!ALLOWED_ROUTINE_SOURCES.has(s.source)) {
    reasons.push(`unapproved_source:${s.source}`);
  }

  const observedMs = Date.parse(s.observed_at);
  const startMs = Date.parse(s.window_start);
  const endMs = Date.parse(s.window_end);
  const maxFutureSkewMs = (opts.maxFutureSkewSec ?? 120) * 1000;

  if (endMs < startMs) {
    reasons.push("window_end_before_start");
  }
  if (observedMs > opts.nowMs + maxFutureSkewMs) {
    reasons.push("observed_at_in_future");
  }
  if (opts.requirePositiveDenominator && (s.denominator === undefined || s.denominator <= 0)) {
    reasons.push("denominator_not_positive");
  }
  if (s.value !== null && !Number.isFinite(s.value)) {
    reasons.push("value_not_finite");
  }

  // Determine final status with strict precedence:
  // INVALID > UNAVAILABLE > STALE > PARTIAL > VALID
  let status: QualityStatus = "VALID";

  if (
    reasons.some(
      (r) =>
        r.startsWith("unapproved_source:") ||
        r === "window_end_before_start" ||
        r === "observed_at_in_future" ||
        r === "value_not_finite",
    ) ||
    s.quality_status === "INVALID"
  ) {
    status = "INVALID";
  } else if (
    s.value === null ||
    s.quality_status === "UNAVAILABLE" ||
    reasons.includes("denominator_not_positive")
  ) {
    status = "UNAVAILABLE";
    if (s.value === null) reasons.push("value_missing");
  } else if (
    opts.nowMs - observedMs > opts.maxAgeSec * 1000 ||
    s.quality_status === "STALE"
  ) {
    status = "STALE";
    reasons.push("exceeded_freshness_sla");
  } else {
    const minCoverage = opts.minCoverage ?? 0.95;
    const minN = opts.smallCellMinN ?? DEFAULT_SMALL_CELL_MIN_N;
    if (s.coverage < minCoverage || s.quality_status === "PARTIAL") {
      status = "PARTIAL";
      if (s.coverage < minCoverage) reasons.push(`coverage_below_${minCoverage}`);
    }
    if (s.sample_size !== undefined && s.sample_size > 0 && s.sample_size < minN) {
      status = "UNAVAILABLE";
      reasons.push(`small_cell_suppressed_lt_${minN}`);
    }
  }

  return {
    metric_key: s.metric_key,
    scope: s.scope,
    window_start: s.window_start,
    window_end: s.window_end,
    observed_at: s.observed_at,
    // Never leak suppressed small-cell or invalid values downstream
    value: status === "VALID" || status === "PARTIAL" || status === "STALE" ? s.value : null,
    denominator: s.denominator,
    sample_size: s.sample_size,
    unit: s.unit,
    source: s.source,
    quality_status: status,
    quality_reasons: reasons,
    coverage: s.coverage,
    definition_version: s.definition_version,
    ...(s.approx ? { approx: true } : {}),
    ...(s.display_value !== undefined ? { display_value: s.display_value } : {}),
  };
}

function makeRejectedSnapshot(
  status: QualityStatus,
  reasons: readonly string[],
): ValidatedMetricSnapshot {
  return {
    metric_key: "unknown",
    scope: "unknown",
    window_start: new Date(0).toISOString(),
    window_end: new Date(0).toISOString(),
    observed_at: new Date(0).toISOString(),
    value: null,
    denominator: undefined,
    sample_size: undefined,
    unit: "unknown",
    source: "unknown",
    quality_status: status,
    quality_reasons: reasons,
    coverage: 0,
    definition_version: "0",
  };
}
