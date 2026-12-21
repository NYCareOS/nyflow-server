import type {
  NotifyLogger,
  OutboundPayload,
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
}

export interface WorkerTickResult {
  readonly claimed: number;
  readonly accepted: number;
  readonly retried: number;
  readonly deadLettered: number;
  readonly unknown: number;
}

/**
 * FR-04 & FR-05: Processes one batch of claimable/lease-expired outbox rows.
 * - Re-checks outbound privacy gate before every send.
 * - Marks ACCEPTED_BY_PROVIDER (never marks incident acknowledged).
 * - Uses exponential backoff + jitter (honoring Retry-After) on transient errors.
 * - Moves permanent rejections or exhausted retries to DEAD_LETTER.
 * - Marks uncertain timeouts as UNKNOWN (requires operator review before resend).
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

  const claimed = await opts.store.claimOutboxBatch({
    workerId: opts.workerId,
    nowIso,
    leaseSec,
    limit: batchSize,
  });

  let accepted = 0;
  let retried = 0;
  let deadLettered = 0;
  let unknown = 0;

  for (const item of claimed) {
    const attemptNo = item.attempts + 1;
    const nowMs = Date.parse(nowIso);

    // Final defense-in-depth privacy check before hitting any provider adapter
    const check = validateOutboundPayload(item.payload);
    if (!check.ok) {
      await opts.store.updateOutboxState({
        id: item.id,
        state: "DEAD_LETTER",
        attempts: attemptNo,
        nextAttemptAt: nowIso,
        leaseUntil: null,
        leaseOwner: null,
      });
      await opts.store.appendNotificationLog({
        outbox_id: item.id,
        attempt_no: attemptNo,
        outcome: "REJECTED",
        provider_ref: null,
        error_category: `privacy_gate:${check.reason}`,
        attempted_at: nowIso,
      });
      deadLettered += 1;
      continue;
    }

    const result = await opts.adapter.send({
      payload: item.payload,
      routeId: item.route_id,
      idempotencyKey: item.idempotency_key,
    });

    switch (result.kind) {
      case "accepted": {
        await opts.store.updateOutboxState({
          id: item.id,
          state: "ACCEPTED_BY_PROVIDER",
          attempts: attemptNo,
          nextAttemptAt: nowIso,
          leaseUntil: null,
          leaseOwner: null,
        });
        await opts.store.appendNotificationLog({
          outbox_id: item.id,
          attempt_no: attemptNo,
          outcome: "ACCEPTED",
          provider_ref: result.providerRef,
          error_category: null,
          attempted_at: nowIso,
        });
        accepted += 1;
        break;
      }

      case "retryable": {
        const exhausted = attemptNo >= maxAttempts;
        const computedDelay = Math.min(
          maxBackoffSec,
          baseBackoffSec * Math.pow(2, attemptNo - 1),
        );
        const jitter = Math.floor(rand() * Math.max(1, computedDelay * 0.25));
        const delaySec =
          result.retryAfterSec !== undefined
            ? Math.max(result.retryAfterSec, 1)
            : computedDelay + jitter;
        const nextAttemptAt = new Date(nowMs + delaySec * 1000).toISOString();

        await opts.store.updateOutboxState({
          id: item.id,
          state: exhausted ? "DEAD_LETTER" : "RETRY_WAIT",
          attempts: attemptNo,
          nextAttemptAt,
          leaseUntil: null,
          leaseOwner: null,
        });
        await opts.store.appendNotificationLog({
          outbox_id: item.id,
          attempt_no: attemptNo,
          outcome: "RETRYABLE",
          provider_ref: null,
          error_category: result.errorCategory,
          attempted_at: nowIso,
        });
        if (exhausted) {
          deadLettered += 1;
        } else {
          retried += 1;
        }
        break;
      }

      case "rejected": {
        await opts.store.updateOutboxState({
          id: item.id,
          state: "DEAD_LETTER",
          attempts: attemptNo,
          nextAttemptAt: nowIso,
          leaseUntil: null,
          leaseOwner: null,
        });
        await opts.store.appendNotificationLog({
          outbox_id: item.id,
          attempt_no: attemptNo,
          outcome: "REJECTED",
          provider_ref: null,
          error_category: result.errorCategory,
          attempted_at: nowIso,
        });
        deadLettered += 1;
        break;
      }

      case "unknown": {
        // Timeout / unknown provider state: do NOT blindly retry; flag for operator review
        await opts.store.updateOutboxState({
          id: item.id,
          state: "UNKNOWN",
          attempts: attemptNo,
          nextAttemptAt: nowIso,
          leaseUntil: null,
          leaseOwner: null,
        });
        await opts.store.appendNotificationLog({
          outbox_id: item.id,
          attempt_no: attemptNo,
          outcome: "UNKNOWN",
          provider_ref: null,
          error_category: result.errorCategory,
          attempted_at: nowIso,
        });
        logger.warn("delivery_outcome_unknown", {
          outbox_id: item.id,
          error_category: result.errorCategory,
        });
        unknown += 1;
        break;
      }

      default: {
        const _exhaustive: never = result;
        return _exhaustive;
      }
    }
  }

  return { claimed: claimed.length, accepted, retried, deadLettered, unknown };
}
