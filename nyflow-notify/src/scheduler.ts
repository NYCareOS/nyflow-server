import type { NotifyLogger, ValidatedMetricSnapshot } from "./types.js";
import { noopLogger } from "./types.js";
import { evaluateDataQuality } from "./qualityGate.js";
import { emitScheduledReport, evaluateRule } from "./ruleEngine.js";
import { processOutboxBatch, type ProviderAdapter } from "./outboxWorker.js";
import type { NotifyStore } from "./store.js";
import type { CollectedInsightBundle } from "./collectors.js";
import { getBangkokDateKey, getBangkokHourMinute, renderDailyBrief } from "./templates.js";

export interface CollectorSource {
  collect(nowIso: string): Promise<CollectedInsightBundle>;
}

export interface SchedulerHealthState {
  readonly lastCollectAt: string | null;
  readonly lastCollectSourceHealth: string;
  readonly lastWorkerTickAt: string | null;
  readonly consecutiveCollectErrors: number;
  /** Collect cycles in a row where the source answered but was not "ok" (HiWin down, stale or stopped). */
  readonly consecutiveSourceProblems: number;
  readonly latestSnapshots: Readonly<Record<string, ValidatedMetricSnapshot>>;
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
}

/**
 * Server-side scheduler and outbox worker loop (PRD Section 12).
 * Safe to restart; upstream failures never crash the scheduler or console.
 */
export class NotifyScheduler {
  private collectTimer: NodeJS.Timeout | null = null;
  private workerTimer: NodeJS.Timeout | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;
  private state: SchedulerHealthState = {
    lastCollectAt: null,
    lastCollectSourceHealth: "idle",
    lastWorkerTickAt: null,
    consecutiveCollectErrors: 0,
    consecutiveSourceProblems: 0,
    latestSnapshots: {},
  };

  constructor(private readonly opts: NotifySchedulerOptions) {}

  getHealth(): SchedulerHealthState {
    return this.state;
  }

  async runCollectOnce(nowIso = new Date().toISOString()): Promise<void> {
    const logger = this.opts.logger ?? noopLogger;
    if (!this.opts.collector) return;

    try {
      const bundle = await this.opts.collector.collect(nowIso);
      const rules = await this.opts.store.listRules();
      const validatedMap: Record<string, ValidatedMetricSnapshot> = { ...this.state.latestSnapshots };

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
        validatedMap[`${snap.metric_key}:${snap.scope}`] = snap;

        for (const rule of rules) {
          if (rule.metric_key === snap.metric_key && rule.scope === snap.scope) {
            await evaluateRule({
              store: this.opts.store,
              ruleId: rule.id,
              snapshot: snap,
              nowIso,
              logger,
            });
          }
        }
      }

      // Daily Brief (INS-001) at Asia/Bangkok target time (default 08:00)
      const targetHour = this.opts.dailyBriefHour ?? 8;
      const targetMinute = this.opts.dailyBriefMinute ?? 0;
      const bkk = getBangkokHourMinute(nowIso);
      if (bkk.hour === targetHour && bkk.minute >= targetMinute && bkk.minute < targetMinute + 15) {
        const periodKey = getBangkokDateKey(nowIso);
        const text = renderDailyBrief(bundle.dailyBrief);
        await emitScheduledReport({
          store: this.opts.store,
          ruleId: "INS-001",
          localPeriodKey: periodKey,
          text,
          nowIso,
        });
      }

      this.state = {
        ...this.state,
        lastCollectAt: nowIso,
        lastCollectSourceHealth: bundle.sourceHealth,
        consecutiveCollectErrors: 0,
        consecutiveSourceProblems: bundle.sourceHealth === "ok" ? 0 : this.state.consecutiveSourceProblems + 1,
        latestSnapshots: validatedMap,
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
      };
    }
  }

  async runWorkerOnce(nowIso = new Date().toISOString()): Promise<void> {
    const logger = this.opts.logger ?? noopLogger;
    try {
      await processOutboxBatch(
        {
          store: this.opts.store,
          adapter: this.opts.adapter,
          workerId: this.opts.workerId,
          logger,
        },
        nowIso,
      );
      this.state = { ...this.state, lastWorkerTickAt: nowIso };
    } catch (err) {
      logger.error("worker_tick_failed", {
        error: err instanceof Error ? err.message : "unknown_error",
      });
    }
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
    const collectMs = this.opts.collectIntervalMs ?? 60_000;
    const workerMs = this.opts.workerIntervalMs ?? 10_000;
    this.stop();

    void this.runCollectOnce();
    void this.runWorkerOnce();

    this.collectTimer = setInterval(() => {
      void this.runCollectOnce();
    }, collectMs);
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
