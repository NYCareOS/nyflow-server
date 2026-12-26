import type { AlertRule, NotifyLogger, ValidatedMetricSnapshot } from "./types.js";
import { noopLogger } from "./types.js";
import { evaluateDataQuality } from "./qualityGate.js";
import { emitScheduledReport, evaluateRule, markRuleStale } from "./ruleEngine.js";
import { processOutboxBatch, type ProviderAdapter } from "./outboxWorker.js";
import type { NotifyStore } from "./store.js";
import { DEFAULT_POLICY, type NotifyPolicy } from "./policy.js";
import { publicSnapshot } from "./bedText.js";
import type { BedNumbers, CollectedInsightBundle } from "./collectors.js";
import { getBangkokDateKey, getBangkokHourMinute, renderDailyBrief, renderDailyBriefFlex } from "./templates.js";

export interface CollectorSource {
  collect(nowIso: string): Promise<CollectedInsightBundle>;
}

/** off = no relay; not_enabled = the relay hears us but will not raise an alarm; old_relay = it has no such address. */
export type RelayWatch = "off" | "waiting" | "watching" | "watching_trial" | "not_enabled" | "old_relay" | "refused" | "unreachable";

export interface SchedulerHealthState {
  readonly lastCollectAt: string | null;
  readonly lastCollectSourceHealth: string;
  readonly lastWorkerTickAt: string | null;
  readonly consecutiveCollectErrors: number;
  /** Collect cycles in a row where the source answered but was not "ok" (HiWin down, stale or stopped). */
  readonly consecutiveSourceProblems: number;
  /** Rounded values only: this state is shown on /health and the console. */
  readonly latestSnapshots: Readonly<Record<string, ValidatedMetricSnapshot>>;
  /** Which bed count the last round judged with. */
  readonly bedNumbers: BedNumbers;
  readonly relayWatch: RelayWatch;
}

export interface NotifySchedulerOptions {
  readonly store: NotifyStore;
  readonly adapter: ProviderAdapter;
  readonly collector?: CollectorSource | undefined;
  readonly workerId: string;
  readonly collectIntervalMs?: number | undefined;
  readonly workerIntervalMs?: number | undefined;
  readonly dailyBriefHour?: number | undefined;
  readonly dailyBriefMinute?: number | undefined;
  readonly logger?: NotifyLogger | undefined;
  /** Delete alert history older than this many days (0 = keep forever). */
  readonly retentionDays?: number | undefined;
  readonly retentionIntervalMs?: number | undefined;
  readonly policy?: Partial<NotifyPolicy> | undefined;
  /** Tells the relay "still working" after a good round, so silence itself becomes an alarm. */
  readonly heartbeat?: { readonly url: string; readonly token: string } | undefined;
}

/**
 * Server-side scheduler and outbox worker loop (PRD Section 12).
 * Safe to restart; upstream failures never crash the scheduler or console.
 */
export class NotifyScheduler {
  private collectTimer: NodeJS.Timeout | null = null;
  private workerTimer: NodeJS.Timeout | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private collecting: Promise<void> | null = null;
  private working: Promise<void> | null = null;
  private state: SchedulerHealthState = {
    lastCollectAt: null,
    lastCollectSourceHealth: "idle",
    lastWorkerTickAt: null,
    consecutiveCollectErrors: 0,
    consecutiveSourceProblems: 0,
    latestSnapshots: {},
    bedNumbers: "none",
    relayWatch: "off",
  };

  private readonly policy: NotifyPolicy;
  private readonly collectIntervalMs: number;
  private lastGoodCollectMs = Number.NEGATIVE_INFINITY;
  private lastBeatMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly opts: NotifySchedulerOptions) {
    this.policy = { ...DEFAULT_POLICY, ...opts.policy };
    this.collectIntervalMs = opts.collectIntervalMs ?? 60_000;
    if (opts.heartbeat) this.state = { ...this.state, relayWatch: "waiting" };
  }

  getHealth(): SchedulerHealthState {
    return this.state;
  }

  /** The dashboard must not report all clear before a first collection or after a stalled loop. */
  isCollectionOverdue(nowMs = Date.now()): boolean {
    return !Number.isFinite(this.lastGoodCollectMs) || nowMs - this.lastGoodCollectMs > 3 * this.collectIntervalMs;
  }

  /** One round at a time: a call during a running round waits for that round. */
  runCollectOnce(nowIso = new Date().toISOString()): Promise<void> {
    this.collecting ??= this.collectOnce(nowIso).finally(() => {
      this.collecting = null;
    });
    return this.collecting;
  }

  runWorkerOnce(nowIso = new Date().toISOString()): Promise<void> {
    this.working ??= this.workOnce(nowIso).finally(() => {
      this.working = null;
    });
    return this.working;
  }

  private async collectOnce(nowIso: string): Promise<void> {
    const logger = this.opts.logger ?? noopLogger;
    if (!this.opts.collector) return;

    let bundle: CollectedInsightBundle | null = null;
    try {
      bundle = await this.opts.collector.collect(nowIso);
      const snapshots: Record<string, ValidatedMetricSnapshot> = {};
      for (const raw of bundle.snapshots) {
        const snap = evaluateDataQuality(raw, {
          nowMs: Date.parse(nowIso),
          maxAgeSec: 1800,
        });
        if (snap.quality_status === "INVALID") {
          logger.warn("collector_snapshot_rejected", {
            metric_key: raw.metric_key,
            reasons: snap.quality_reasons,
          });
          continue;
        }
        snapshots[`${snap.metric_key}:${snap.scope}`] = snap;
      }
      const failed = await this.evaluateRules(await this.opts.store.listRules(), snapshots, nowIso);
      await this.emitDailyBrief(bundle, nowIso);
      if (failed > 0) throw new Error(`rule_evaluation_failed:${failed}`);
      this.lastGoodCollectMs = Date.parse(nowIso);

      this.state = {
        ...this.state,
        lastCollectAt: nowIso,
        lastCollectSourceHealth: bundle.sourceHealth,
        consecutiveCollectErrors: 0,
        consecutiveSourceProblems: bundle.sourceHealth === "ok" ? 0 : this.state.consecutiveSourceProblems + 1,
        latestSnapshots: Object.fromEntries(Object.entries(snapshots).map(([k, s]) => [k, publicSnapshot(s)])),
        bedNumbers: bundle.bedNumbers ?? "none",
      };
    } catch (err) {
      logger.error("collector_cycle_failed", {
        error: err instanceof Error ? err.message : "unknown_error",
      });
      this.state = {
        ...this.state,
        lastCollectAt: nowIso,
        lastCollectSourceHealth: "error",
        consecutiveCollectErrors: this.state.consecutiveCollectErrors + 1,
        consecutiveSourceProblems: this.state.consecutiveSourceProblems + 1,
        latestSnapshots: {},
        bedNumbers: "none",
      };
      if (!bundle) {
        try {
          await this.evaluateRules(await this.opts.store.listRules(), {}, nowIso);
        } catch (staleErr) {
          logger.error("mark_stale_failed", { error: staleErr instanceof Error ? staleErr.message : "unknown_error" });
        }
      }
    }
  }

  /** Every rule gets its sample, or is told that none came. One failing rule does not stop the others. */
  private async evaluateRules(
    rules: readonly AlertRule[],
    snapshots: Readonly<Record<string, ValidatedMetricSnapshot>>,
    nowIso: string,
  ): Promise<number> {
    const logger = this.opts.logger ?? noopLogger;
    const { store } = this.opts;
    let failed = 0;
    for (const rule of rules) {
      if (rule.comparator === "SCHEDULE" || !rule.enabled) continue;
      const snapshot = snapshots[`${rule.metric_key}:${rule.scope}`];
      try {
        if (snapshot) await evaluateRule({ store, ruleId: rule.id, snapshot, nowIso, logger, policy: this.policy });
        else await markRuleStale({ store, ruleId: rule.id, scope: rule.scope, quality: "MISSING", logger });
      } catch (err) {
        failed += 1;
        logger.error("rule_evaluation_failed", {
          rule_id: rule.id,
          error: err instanceof Error ? err.message : "unknown_error",
        });
      }
    }
    return failed;
  }

  /** Daily Brief (INS-001) at Asia/Bangkok target time (default 08:00) */
  private async emitDailyBrief(bundle: CollectedInsightBundle, nowIso: string): Promise<void> {
    const targetHour = this.opts.dailyBriefHour ?? 8;
    const targetMinute = this.opts.dailyBriefMinute ?? 0;
    const bkk = getBangkokHourMinute(nowIso);
    const late = (bkk.hour - targetHour) * 60 + bkk.minute - targetMinute;
    if (late < 0 || late >= this.policy.briefUntilMin) return;
    const fresh = bundle.dailyBrief.qualityStatus === "VALID" || bundle.dailyBrief.qualityStatus === "PARTIAL";
    if (!fresh && late < this.policy.briefWaitMin) return;
    const flex = this.policy.textStyle === "current" ? renderDailyBriefFlex(bundle.dailyBrief) : undefined;
    const res = await emitScheduledReport({
      store: this.opts.store,
      ruleId: "INS-001",
      localPeriodKey: getBangkokDateKey(nowIso),
      text: renderDailyBrief(bundle.dailyBrief, this.policy.textStyle),
      ...(flex ? { flex } : {}),
      nowIso,
    });
    if (res.reason === "no_route" || res.reason?.startsWith("privacy_blocked")) {
      (this.opts.logger ?? noopLogger).error("daily_brief_not_sent", { reason: res.reason });
    }
  }

  private async workOnce(nowIso: string): Promise<void> {
    const logger = this.opts.logger ?? noopLogger;
    try {
      await processOutboxBatch(
        {
          store: this.opts.store,
          adapter: this.opts.adapter,
          workerId: this.opts.workerId,
          logger,
          maxAttempts: this.policy.maxAttempts,
          maxBackoffSec: this.policy.maxBackoffSec,
          shouldStop: () => this.stopping,
        },
        nowIso,
      );
      this.state = { ...this.state, lastWorkerTickAt: nowIso };
      await this.beat(nowIso);
    } catch (err) {
      logger.error("worker_tick_failed", {
        error: err instanceof Error ? err.message : "unknown_error",
      });
    }
  }

  /** Only after reading, judging, saving and the send queue all worked; a dead relay must not break the round. */
  private async beat(nowIso: string): Promise<void> {
    const hb = this.opts.heartbeat;
    const nowMs = Date.parse(nowIso);
    if (!hb || nowMs - this.lastGoodCollectMs > 180_000 || nowMs - this.lastBeatMs < 55_000) return;
    try {
      const res = await fetch(hb.url, { method: "POST", headers: { authorization: `Bearer ${hb.token}` }, signal: AbortSignal.timeout(5_000) });
      const body = (await res.json().catch(() => null)) as { watching?: unknown; dry_run?: unknown } | null;
      if (res.status < 500) this.lastBeatMs = nowMs; // a refusal will not change in ten seconds
      this.setRelayWatch(res.ok ? (body?.watching !== true ? "not_enabled" : body.dry_run === true ? "watching_trial" : "watching") : res.status === 404 ? "old_relay" : res.status < 500 ? "refused" : "unreachable");
    } catch {
      // The relay is off: it raises its own alarm when it comes back and hears nothing.
      this.setRelayWatch("unreachable");
    }
  }

  private setRelayWatch(relayWatch: RelayWatch): void {
    if (relayWatch === this.state.relayWatch) return;
    this.state = { ...this.state, relayWatch };
    const logger = this.opts.logger ?? noopLogger;
    if (relayWatch === "watching") logger.info("relay_watch", { state: relayWatch });
    else logger.warn("relay_watch", { state: relayWatch });
  }

  /** After stop(): waits for the round in progress so its result is saved before the database closes. */
  async drain(): Promise<void> {
    await Promise.allSettled([this.collecting, this.working]);
  }

  async runRetentionOnce(nowIso = new Date().toISOString()): Promise<void> {
    const logger = this.opts.logger ?? noopLogger;
    const days = this.opts.retentionDays ?? 0;
    if (!(days > 0)) return;
    const cutoffIso = new Date(Date.parse(nowIso) - days * 86_400_000).toISOString();
    try {
      const counts = await this.opts.store.purgeHistoryBefore(cutoffIso);
      logger.info("retention_purged", { days, cutoffIso, ...counts });
    } catch (err) {
      logger.error("retention_failed", { error: err instanceof Error ? err.message : "unknown_error" });
    }
  }

  start(): void {
    const workerMs = this.opts.workerIntervalMs ?? 10_000;
    this.stop();
    this.stopping = false;

    void this.runCollectOnce();
    void this.runWorkerOnce();

    this.collectTimer = setInterval(() => {
      void this.runCollectOnce();
    }, this.collectIntervalMs);
    this.workerTimer = setInterval(() => {
      void this.runWorkerOnce();
    }, workerMs);
    if ((this.opts.retentionDays ?? 0) > 0) {
      void this.runRetentionOnce();
      this.retentionTimer = setInterval(() => {
        void this.runRetentionOnce();
      }, this.opts.retentionIntervalMs ?? 6 * 3_600_000);
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.collectTimer) {
      clearInterval(this.collectTimer);
      this.collectTimer = null;
    }
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
  }
}
