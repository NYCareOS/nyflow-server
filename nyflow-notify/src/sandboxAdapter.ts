import type { OutboundPayload, ProviderSendResult } from "./types.js";
import type { ProviderAdapter } from "./outboxWorker.js";
import type { NotifyStore } from "./store.js";

export interface SandboxWebhookAdapterConfig {
  readonly store: NotifyStore;
  readonly endpointUrl: string;
  readonly bearerToken?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowLocalHttp?: boolean | undefined;
  /** อนุญาต http:// ไปเครื่องช่วยส่ง (nyflow-relay) ในวง LAN ส่วนตัว 10/8, 172.16/12, 192.168/16 */
  readonly allowLanHttp?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  /** Lets the relay add the "รับทราบ" button to alarms that are still open. */
  readonly lineAck?: boolean | undefined;
}

export function isPrivateLanIPv4(hostname: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** https, or plain http only to this machine or the private LAN when that is switched on. */
export function endpointAllowed(url: URL, allow: { readonly allowLocalHttp?: boolean | undefined; readonly allowLanHttp?: boolean | undefined }): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const isLocal = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return Boolean((allow.allowLocalHttp && isLocal) || (allow.allowLanHttp && isPrivateLanIPv4(url.hostname)));
}

/** nyflow-relay takes messages at /send, signs of life at /heartbeat and hands over button presses at /acks; any other address is not a relay. */
export function relayHeartbeatUrl(sendUrl: string | undefined, allow: Parameters<typeof endpointAllowed>[1], path = "/heartbeat"): string | null {
  if (!sendUrl || !URL.canParse(sendUrl)) return null;
  const url = new URL(sendUrl);
  if (!url.pathname.endsWith("/send") || !endpointAllowed(url, allow)) return null;
  url.pathname = url.pathname.replace(/\/send$/, path);
  url.search = "";
  return url.href;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const num = Number(header.trim());
  if (Number.isFinite(num) && num >= 0) return Math.ceil(num);
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) {
    return Math.max(1, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

const SANDBOX_DESTINATION = /^sandbox[-:_]/i;

/** Errors that mean no connection was made, so the message cannot have arrived. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

function neverConnected(err: unknown): boolean {
  const cause = err instanceof Error ? (err.cause as { code?: unknown; errors?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string" && NEVER_CONNECTED.has(cause.code)) return true;
  // Node reports one error per address when a name has several.
  return Array.isArray(cause?.errors) && cause.errors.length > 0 &&
    cause.errors.every((e: { code?: string }) => NEVER_CONNECTED.has(e?.code ?? ""));
}

/**
 * PRD FR-05: Sandbox provider adapter for Phase 2 integration testing.
 * - Refuses to send to any route not explicitly marked `sandbox: true` and `enabled: true`.
 * - Enforces HTTPS unless `allowLocalHttp` is true for localhost/127.0.0.1 tests.
 * - Never guesses MOPH Notify endpoints or logs credentials.
 * - Maps 429/5xx -> retryable (with Retry-After), 4xx -> rejected.
 * - Timeout, 409, a broken connection or a 2xx without a reference -> unknown.
 */
export class SandboxWebhookAdapter implements ProviderAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: SandboxWebhookAdapterConfig) {
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = config.timeoutMs ?? 8_000;
  }

  async send(args: {
    readonly payload: OutboundPayload;
    readonly routeId: string;
    readonly idempotencyKey: string;
  }): Promise<ProviderSendResult> {
    if (!endpointAllowed(new URL(this.config.endpointUrl), this.config)) {
      return { kind: "rejected", errorCategory: "insecure_endpoint_protocol" };
    }

    const route = await this.config.store.getRouteById(args.routeId);
    if (!route) {
      return { kind: "rejected", errorCategory: "route_not_found" };
    }
    if (!route.enabled) {
      return { kind: "rejected", errorCategory: "route_disabled" };
    }
    if (!route.sandbox) {
      // Phase 2 guardrail: never send to non-sandbox routes before Phase 3 sign-off
      return { kind: "rejected", errorCategory: "non_sandbox_route_blocked" };
    }

    if (route.channel_enabled === false) {
      return { kind: "rejected", errorCategory: "channel_disabled" };
    }
    // The flag alone is one mistaken edit away from a real group; the name must agree with it.
    if (!SANDBOX_DESTINATION.test(route.destination_ref)) {
      return { kind: "rejected", errorCategory: "sandbox_destination_mismatch" };
    }

    const incident = this.config.lineAck ? await this.config.store.getIncidentById(args.payload.incident_id) : null;
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "idempotency-key": args.idempotencyKey,
    };
    if (this.config.bearerToken) {
      headers.authorization = `Bearer ${this.config.bearerToken}`;
    }

    try {
      const res = await this.fetchImpl(this.config.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: args.idempotencyKey,
          route_id: route.id,
          destination_ref: route.destination_ref,
          module: args.payload.module,
          severity: args.payload.severity,
          incident_id: args.payload.incident_id,
          event_type: args.payload.event_type,
          text: args.payload.text,
          ...(args.payload.flex ? { flex: args.payload.flex } : {}),
          ...(incident && incident.state !== "RESOLVED" ? { ack_scope: incident.scope } : {}),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.ok) {
        // Without a readable reference nobody can tell that the message was taken
        const body = (await res.json().catch(() => null)) as { id?: unknown; ref?: unknown; dry_run?: unknown } | null;
        const providerRef = [body?.id, body?.ref].find((v): v is string => typeof v === "string" && v.length > 0);
        if (body?.dry_run === true) return { kind: "simulated", providerRef: providerRef ?? "dry-run" };
        if (!providerRef) return { kind: "unknown", errorCategory: "unverified_2xx_unknown" };
        return { kind: "accepted", providerRef };
      }

      if (res.status === 409) {
        // The relay took this key before but cannot say whether the message arrived
        return { kind: "unknown", errorCategory: "provider_409_unknown" };
      }

      if (res.status === 429) {
        return {
          kind: "retryable",
          errorCategory: "rate_limited_429",
          retryAfterSec: parseRetryAfter(res.headers.get("retry-after")) ?? 60,
        };
      }
      if (res.status >= 500) {
        const retryAfterSec = parseRetryAfter(res.headers.get("retry-after"));
        return retryAfterSec !== undefined
          ? { kind: "retryable", errorCategory: `provider_5xx_${res.status}`, retryAfterSec }
          : { kind: "retryable", errorCategory: `provider_5xx_${res.status}` };
      }
      return {
        kind: "rejected",
        errorCategory: `provider_4xx_${res.status}`,
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : "Error";
      if (name === "TimeoutError" || name === "AbortError") {
        // PRD FR-04: Timeout outcome is UNKNOWN — never blindly retry
        return { kind: "unknown", errorCategory: "timeout_unknown" };
      }
      return neverConnected(err)
        ? { kind: "retryable", errorCategory: "network_error" }
        : { kind: "unknown", errorCategory: "connection_lost_unknown" };
    }
  }
}
