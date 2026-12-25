import type { MetricSnapshotInput, QualityStatus } from "./types.js";
import type { DailyBriefInput } from "./templates.js";

/**
 * Mirrors NYFlow Insight's /health and /api/data JSON structures (read-only aggregate only).
 */
export interface NyflowServerHealth {
  readonly web?: string;
  readonly data?: string;
  readonly fetchedAt?: string | null;
  readonly scan?: string;
}

export interface NyflowServerData {
  readonly status?: {
    readonly now?: string;
    readonly error?: string | null;
    readonly fetchedAt?: string | null;
    readonly latest?: string | null;
    readonly latestAge?: number | null;
    readonly stopped?: boolean;
    readonly stale?: boolean;
  };
  readonly today?: {
    readonly clin?: readonly {
      readonly id: string;
      readonly label: string;
      readonly n: number;
    }[];
    readonly ward?: {
      readonly used: number;
      readonly rows: readonly [string, number, number | null, number, number][];
    } | null;
    readonly missing?: readonly string[];
    readonly balanced?: boolean;
    /** Insight rounds today's counts to the nearest 5 (TODAY_COUNTS=round5). */
    readonly rounded?: boolean;
  } | null;
}

export interface CollectedInsightBundle {
  readonly snapshots: readonly MetricSnapshotInput[];
  readonly dailyBrief: DailyBriefInput;
  readonly sourceHealth: "ok" | "stale" | "stopped" | "error" | "starting";
  readonly bedNumbers?: BedNumbers;
}

/**
 * Which bed count the threshold is compared with. exact_internal: from Insight's internal port;
 * rounded_fallback: that port is set up but gave nothing usable; rounded: not set up;
 * plain: Insight does not round (TODAY_COUNTS=exact); none: no bed count at all.
 */
export type BedNumbers = "exact_internal" | "rounded_fallback" | "rounded" | "plain" | "none";

/** Insight's internal `GET /beds`: decides only, never shown, logged or sent. */
export interface ExactBeds {
  readonly fetchedAt: string;
  readonly used: number;
  readonly open: number;
}

const openBedsOf = (data: NyflowServerData): number =>
  (data.today?.ward?.rows ?? []).reduce((acc, row) => acc + (typeof row[2] === "number" && row[2] > 0 ? row[2] : 0), 0);

/** The exact count must belong to the very same reading as the rounded one, or the two could contradict each other. */
export function matchingExact(raw: unknown, data: NyflowServerData): ExactBeds | null {
  const e = raw as Partial<ExactBeds> | null;
  const used = data.today?.ward?.used;
  if (!e || typeof e !== "object" || !Number.isInteger(e.used) || !Number.isInteger(e.open) || typeof used !== "number" || used < 0) return null;
  const same = e.used! >= 0 && e.open! > 0 && e.open === openBedsOf(data) && Math.abs(e.used! - used) <= 2;
  return same && typeof e.fetchedAt === "string" && e.fetchedAt === data.status?.fetchedAt ? { fetchedAt: e.fetchedAt, used: e.used!, open: e.open! } : null;
}

/** Null when the source did not say when it read the data; "now" would make old data look fresh. */
function parseThaiTimestampToIso(thai: string | null | undefined): string | null {
  if (!thai || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(thai)) return null;
  const parsed = Date.parse(`${thai.replace(" ", "T")}:00+07:00`);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/**
 * Pure mapper from NYFlow Insight /health + /api/data into validated-ready MetricSnapshotInputs.
 * - Never invents 0 for missing or small-cell suppressed (-1/-2) values.
 * - Flags STALE/UNAVAILABLE when upstream reports stale, stopped, or missing denominator.
 */
export function mapNyflowServerToSnapshots(args: {
  readonly health: NyflowServerHealth | null;
  readonly data: NyflowServerData | null;
  readonly nowIso: string;
  readonly dashboardUrl?: string | undefined;
  /** Exact bed count for deciding only (see matchingExact); texts keep the rounded number. */
  readonly exact?: ExactBeds | null | undefined;
}): CollectedInsightBundle {
  const { health, data, nowIso, dashboardUrl } = args;
  const nowMs = Date.parse(nowIso);
  const windowStart = new Date(nowMs - 5 * 60_000).toISOString();

  if (!health || !data || !data.today) {
    const status = health?.data === "starting" ? "starting" : "error";
    // Nothing has been read yet: that is not proof of health, so it must not close a source alarm.
    const unknown = status === "starting";
    const monitorSnapshot: MetricSnapshotInput = {
      metric_key: "device_heartbeat_age_sec",
      scope: "INFRA",
      window_start: windowStart,
      window_end: nowIso,
      observed_at: nowIso,
      value: unknown ? null : 999,
      unit: "sec",
      source: "nyflow-monitor",
      quality_status: unknown ? "UNAVAILABLE" : "VALID",
      coverage: 1,
      definition_version: "v1",
    };
    const bedUnavailable: MetricSnapshotInput = {
      metric_key: "bed_occupancy_pct",
      scope: "IPD",
      window_start: windowStart,
      window_end: nowIso,
      observed_at: nowIso,
      value: null,
      denominator: 0,
      unit: "%",
      source: "nyflow-insight",
      quality_status: "UNAVAILABLE",
      coverage: 0,
      definition_version: "v1",
    };
    return {
      snapshots: [bedUnavailable, monitorSnapshot],
      dailyBrief: {
        generatedAtIso: nowIso,
        opdCumulative: null,
        erCumulative: null,
        occupiedBeds: null,
        openBeds: null,
        fetchedAtLabel: health?.fetchedAt ?? null,
        qualityStatus: "UNAVAILABLE",
        missingParts: ["nyflow-server-unreachable"],
        dashboardUrl,
      },
      sourceHealth: status,
    };
  }

  const st = data.status ?? {};
  const today = data.today;
  const observedAt = parseThaiTimestampToIso(st.fetchedAt ?? health.fetchedAt);
  const isStopped = Boolean(st.stopped || health.data === "stopped");
  const isStale = Boolean(st.stale || health.data === "stale");
  // "partial" = HiWin answered but some parts are missing; the brief names them, so it is not an outage.
  const hasError = Boolean(!observedAt || st.error || (health.data && !["ok", "partial", "stale", "stopped", "starting"].includes(health.data)));

  const sourceHealth: CollectedInsightBundle["sourceHealth"] = hasError
    ? "error"
    : isStopped
      ? "stopped"
      : isStale
        ? "stale"
        : "ok";

  // 1. Bed occupancy (INS-002): sum open staffed beds where beds > 0
  const ward = today.ward;
  const openBeds = openBedsOf(data);
  const usedBeds = ward && typeof ward.used === "number" && ward.used >= 0 ? ward.used : null;

  let bedQuality: QualityStatus = "VALID";
  let bedPct: number | null = null;
  if (hasError || !ward || usedBeds === null || openBeds <= 0) {
    bedQuality = "UNAVAILABLE";
  } else if (isStopped || isStale) {
    bedQuality = "STALE";
    bedPct = Number(((usedBeds / openBeds) * 100).toFixed(1));
  } else {
    bedPct = Number(((usedBeds / openBeds) * 100).toFixed(1));
  }

  const exact = args.exact ?? null;
  const shownPct = bedPct;
  if (exact && bedPct !== null) bedPct = (exact.used / exact.open) * 100;

  const bedSnapshot: MetricSnapshotInput = {
    metric_key: "bed_occupancy_pct",
    scope: "IPD",
    window_start: windowStart,
    window_end: nowIso,
    observed_at: observedAt ?? nowIso,
    value: bedPct,
    denominator: openBeds,
    unit: "%",
    source: "nyflow-insight",
    quality_status: bedQuality,
    coverage: bedQuality === "VALID" ? 1 : 0.5,
    definition_version: "v1",
    ...(today.rounded === true ? { approx: true } : {}),
    ...(exact && shownPct !== null ? { display_value: shownPct } : {}),
  };

  // 2. Monitor health (MON-001): heartbeat age / data freshness
  const fetchedAgeSec = observedAt ? Math.max(0, Math.floor((nowMs - Date.parse(observedAt)) / 1000)) : 0;
  const monitorAgeSec = hasError || isStopped || isStale ? Math.max(fetchedAgeSec, 120) : 0;

  const monitorSnapshot: MetricSnapshotInput = {
    metric_key: "device_heartbeat_age_sec",
    scope: "INFRA",
    window_start: windowStart,
    window_end: nowIso,
    observed_at: nowIso,
    value: monitorAgeSec,
    unit: "sec",
    source: "nyflow-monitor",
    quality_status: "VALID",
    coverage: 1,
    definition_version: "v1",
  };

  // 3. Daily Brief payload (INS-001)
  const findClin = (id: string): number | null => {
    const found = today.clin?.find((c) => c.id === id);
    return found ? found.n : null;
  };
  const missingParts = today.missing ?? [];
  const briefQuality: QualityStatus = hasError
    ? "UNAVAILABLE"
    : isStopped || isStale
      ? "STALE"
      : missingParts.length > 0 || today.balanced !== true || bedPct === null
        ? "PARTIAL"
        : "VALID";

  return {
    snapshots: [bedSnapshot, monitorSnapshot],
    dailyBrief: {
      generatedAtIso: nowIso,
      opdCumulative: findClin("10100"),
      erCumulative: findClin("20100"),
      occupiedBeds: usedBeds,
      rounded: today.rounded === true,
      openBeds: openBeds > 0 ? openBeds : null,
      fetchedAtLabel: st.fetchedAt ?? health.fetchedAt ?? null,
      qualityStatus: briefQuality,
      missingParts,
      dashboardUrl,
    },
    sourceHealth,
  };
}

export interface NyflowServerCollectorConfig {
  readonly baseUrl: string;
  readonly viewPassword?: string | undefined;
  /** Insight's internal port and its own key; without both, the rounded count decides. */
  readonly internalUrl?: string | undefined;
  readonly internalKey?: string | undefined;
  readonly dashboardUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

/**
 * Pulls aggregate JSON from NYFlow Insight (/health + /api/data) over hospital LAN.
 * Never throws on upstream outage — returns UNAVAILABLE + MON-001 alert snapshot instead.
 */
export class NyflowServerCollector {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: NyflowServerCollectorConfig) {
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = config.timeoutMs ?? 5_000;
  }

  async collect(nowIso: string): Promise<CollectedInsightBundle> {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    let health: NyflowServerHealth | null = null;
    let data: NyflowServerData | null = null;

    try {
      const hRes = await this.fetchImpl(`${base}/health`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (hRes.ok) {
        health = (await hRes.json()) as NyflowServerHealth;
      }
    } catch {
      health = null;
    }

    if (health) data = await this.readData(base);

    const { internalUrl, internalKey } = this.config;
    const rounded = data?.today?.rounded === true;
    let exact: ExactBeds | null = null;
    if (data && rounded && internalUrl && internalKey) {
      exact = matchingExact(await this.readExact(internalUrl, internalKey), data);
      if (!exact) {
        // Insight may have finished a new reading between the two requests: take both again, once.
        const again = await this.readData(base);
        if (again?.today) {
          data = again;
          exact = matchingExact(await this.readExact(internalUrl, internalKey), again);
        }
      }
    }

    const bundle = mapNyflowServerToSnapshots({
      exact,
      health,
      data,
      nowIso,
      dashboardUrl: this.config.dashboardUrl,
    });
    const known = (data?.today?.ward?.used ?? -1) >= 0;
    const bedNumbers: BedNumbers = !known ? "none" : exact ? "exact_internal" : !rounded ? "plain" : internalUrl && internalKey ? "rounded_fallback" : "rounded";
    return { ...bundle, bedNumbers };
  }

  private async readData(base: string): Promise<NyflowServerData | null> {
    const headers: Record<string, string> = {};
    if (this.config.viewPassword) {
      headers.authorization = "Basic " + Buffer.from(`nyflow:${this.config.viewPassword}`).toString("base64");
    }
    return (await this.readJson(`${base}/api/data`, headers)) as NyflowServerData | null;
  }

  private readExact(internalUrl: string, key: string): Promise<unknown> {
    return this.readJson(`${internalUrl.replace(/\/+$/, "")}/beds`, { authorization: `Bearer ${key}` });
  }

  private async readJson(url: string, headers: Record<string, string>): Promise<unknown> {
    try {
      const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }
}
