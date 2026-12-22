import type {
  NotificationLogEntry,
  NotifyLogger,
  OutboundPayload,
  OutboxRecord,
  ProviderSendResult,
} from "./types.js";
import { noopLogger } from "./types.js";
import { validateOutboundPayload } from "./privacy.js";
import type { NotifyStore } from "./store.js";

export interface ProviderAdapter {
  send(args: {
    readonly payload: OutboundPayload;
    readonly routeId: string;
    readonly idempotencyKey: string;
  }): Promise<ProviderSendResult>;
}

/**
 * Default safe mock adapter for Phase 1 & synthetic testing.
 * Never makes external network calls or guesses MOPH Notify endpoints.
 */
export class MockProviderAdapter implements ProviderAdapter {
  public readonly sent: {
    readonly routeId: string;
    readonly idempotencyKey: string;
    readonly payload: OutboundPayload;
  }[] = [];

  constructor(
    private readonly handler?: (args: {
      readonly payload: OutboundPayload;
      readonly routeId: string;
      readonly idempotencyKey: string;
    }) => Promise<ProviderSendResult> | ProviderSendResult,
  ) {}

  async send(args: {
    readonly payload: OutboundPayload;
    readonly routeId: string;
    readonly idempotencyKey: string;
  }): Promise<ProviderSendResult> {
    if (this.handler) {
      return this.handler(args);
    }
    this.sent.push(args);
    return { kind: "accepted", providerRef: `mock-ref-${this.sent.length}` };
  }
}

/** Used when no relay is set up: records what would be sent and says plainly that nothing was. */
export class SimulatedProviderAdapter implements ProviderAdapter {
  async send(args: { readonly idempotencyKey: string }): Promise<ProviderSendResult> {
    return { kind: "simulated", providerRef: `simulated:${args.idempotencyKey}` };
  }
}

export interface OutboxWorkerOptions {
  readonly store: NotifyStore;
  readonly adapter: ProviderAdapter;
  readonly workerId: string;
  readonly leaseSec?: number;
  readonly maxAttempts?: number;
  readonly baseBackoffSec?: number;
  readonly maxBackoffSec?: number;
  readonly random?: () => number;
  readonly logger?: NotifyLogger;
  /** Checked before each message so a shutdown does not start another send. */
  readonly shouldStop?: () => boolean;
}

export interface WorkerTickResult {
  readonly claimed: number;
  readonly accepted: number;
  readonly simulated: number;
  readonly retried: number;
  readonly deadLettered: number;
  readonly unknown: number;
}

type Settled = Pick<OutboxRecord, "state"> & {
  readonly outcome: NotificationLogEntry["outcome"];
  readonly providerRef: string | null;
  readonly errorCategory: string | null;
  readonly delaySec: number;
};

/**
 * FR-04 & FR-05: Sends up to `batchSize` waiting messages, one at a time.
 * - Takes one message, saves "sending started", sends, then saves the result and its log together.
 *   Taking them one by one keeps a slow batch from outliving its lease.
 * - Re-checks the outbound privacy gate before every send.
 * - Exponential backoff + jitter (honoring Retry-After) only when the message surely did not arrive.
 * - Anything uncertain (timeout, crash after sending started, adapter exception) becomes UNKNOWN and
 *   waits for an operator; it is never resent automatically.
 */
export async function processOutboxBatch(
  opts: OutboxWorkerOptions,
  nowIso: string,
  batchSize = 20,
): Promise<WorkerTickResult> {
  const logger = opts.logger ?? noopLogger;
  const leaseSec = opts.leaseSec ?? 60;
  const maxAttempts = opts.maxAttempts ?? 5;
  const baseBackoffSec = opts.baseBackoffSec ?? 15;
  const maxBackoffSec = opts.maxBackoffSec ?? 900;
  const rand = opts.random ?? Math.random;
  const startedMs = Date.now();
  const clock = () => new Date(Date.parse(nowIso) + (Date.now() - startedMs)).toISOString();

  const totals = { claimed: 0, accepted: 0, simulated: 0, retried: 0, deadLettered: 0, unknown: 0 };

  for (const id of await opts.store.expireStartedSends(clock())) {
    logger.warn("delivery_outcome_unknown", { outbox_id: id, error_category: "worker_lost_after_send_started" });
    totals.unknown += 1;
  }

  const settle = (result: ProviderSendResult, attemptNo: number): Settled => {
    switch (result.kind) {
      case "accepted":
        return { state: "ACCEPTED_BY_PROVIDER", outcome: "ACCEPTED", providerRef: result.providerRef, errorCategory: null, delaySec: 0 };
      case "simulated":
        return { state: "SIMULATED", outcome: "SIMULATED", providerRef: result.providerRef, errorCategory: null, delaySec: 0 };
      case "retryable": {
        const computedDelay = Math.min(maxBackoffSec, baseBackoffSec * Math.pow(2, attemptNo - 1));
        const jitter = Math.floor(rand() * Math.max(1, computedDelay * 0.25));
        return {
          state: attemptNo >= maxAttempts ? "DEAD_LETTER" : "RETRY_WAIT",
          outcome: "RETRYABLE",
          providerRef: null,
          errorCategory: result.errorCategory,
          delaySec: result.retryAfterSec !== undefined ? Math.max(result.retryAfterSec, 1) : computedDelay + jitter,
        };
      }
      case "rejected":
        return { state: "DEAD_LETTER", outcome: "REJECTED", providerRef: null, errorCategory: result.errorCategory, delaySec: 0 };
      case "unknown":
        return { state: "UNKNOWN", outcome: "UNKNOWN", providerRef: null, errorCategory: result.errorCategory, delaySec: 0 };
      default: {
        const _exhaustive: never = result;
        return _exhaustive;
      }
    }
  };

  while (totals.claimed < batchSize && !opts.shouldStop?.()) {
    const [item] = await opts.store.claimOutboxBatch({ workerId: opts.workerId, nowIso: clock(), leaseSec, limit: 1 });
    if (!item?.claim_token) break;
    totals.claimed += 1;
    const claimToken = item.claim_token;
    const attemptNo = item.attempts + 1;
    const attemptedAt = clock();

    // Final defense-in-depth privacy check before hitting any provider adapter
    const check = validateOutboundPayload(item.payload);
    let result: ProviderSendResult;
    if (!check.ok) {
      result = { kind: "rejected", errorCategory: `privacy_gate:${check.reason}` };
    } else {
      if (!(await opts.store.markSendStarted({ id: item.id, claimToken, nowIso: attemptedAt, leaseSec }))) {
        logger.warn("delivery_claim_lost", { outbox_id: item.id, before_send: true });
        continue;
      }
      try {
        result = await opts.adapter.send({
          payload: item.payload,
          routeId: item.route_id,
          idempotencyKey: item.idempotency_key,
        });
      } catch {
        result = { kind: "unknown", errorCategory: "adapter_error_unknown" };
      }
    }

    const s = settle(result, attemptNo);
    const saved = await opts.store.finishOutbox({
      id: item.id,
      claimToken,
      state: s.state,
      attempts: attemptNo,
      nextAttemptAt: new Date(Date.parse(clock()) + s.delaySec * 1000).toISOString(),
      log: {
        outbox_id: item.id,
        attempt_no: attemptNo,
        outcome: s.outcome,
        provider_ref: s.providerRef,
        error_category: s.errorCategory,
        attempted_at: attemptedAt,
      },
    });
    if (!saved) {
      // Our lease ran out while sending; another worker already recorded the row as UNKNOWN.
      logger.warn("delivery_claim_lost", { outbox_id: item.id, outcome: s.outcome });
      continue;
    }
    if (s.state === "ACCEPTED_BY_PROVIDER") totals.accepted += 1;
    else if (s.state === "SIMULATED") totals.simulated += 1;
    else if (s.state === "RETRY_WAIT") totals.retried += 1;
    else if (s.state === "DEAD_LETTER") totals.deadLettered += 1;
    else if (s.state === "UNKNOWN") totals.unknown += 1;
    if (s.state === "UNKNOWN" || s.state === "DEAD_LETTER") {
      logger.warn(s.state === "UNKNOWN" ? "delivery_outcome_unknown" : "delivery_failed", {
        outbox_id: item.id,
        error_category: s.errorCategory,
      });
    }
  }

  return totals;
}
