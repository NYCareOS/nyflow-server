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
}

export function isPrivateLanIPv4(hostname: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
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

/**
 * PRD FR-05: Sandbox provider adapter for Phase 2 integration testing.
 * - Refuses to send to any route not explicitly marked `sandbox: true` and `enabled: true`.
 * - Enforces HTTPS unless `allowLocalHttp` is true for localhost/127.0.0.1 tests.
 * - Never guesses MOPH Notify endpoints or logs credentials.
 * - Maps 429/5xx -> retryable (with Retry-After), 4xx -> rejected, timeout -> unknown.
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
    const url = new URL(this.config.endpointUrl);
    const isLocal = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    const isLan = isPrivateLanIPv4(url.hostname);
    const httpAllowed =
      url.protocol === "http:" &&
      ((this.config.allowLocalHttp && isLocal) || (this.config.allowLanHttp && isLan));
    if (url.protocol !== "https:" && !httpAllowed) {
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
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.ok) {
        let providerRef = `sandbox-http-${res.status}`;
        try {
          const body = (await res.json()) as { id?: string; ref?: string };
          if (typeof body.id === "string" && body.id.length > 0) providerRef = body.id;
          else if (typeof body.ref === "string" && body.ref.length > 0) providerRef = body.ref;
        } catch {
          // Plain 2xx response without JSON body is still accepted
        }
        return { kind: "accepted", providerRef };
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
      return { kind: "retryable", errorCategory: "network_error" };
    }
  }
}
