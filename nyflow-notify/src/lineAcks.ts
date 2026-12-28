import { z } from "zod";
import type { NotifyApiService } from "./api.js";
import type { NotifyStore } from "./store.js";
import { noopLogger, type NotifyLogger } from "./types.js";

/** Only these units may be acknowledged from LINE, whatever the outside page says. */
const LINE_SCOPES = ["IPD", "INFRA"] as const;

const PressSchema = z.object({
  incident_id: z.string().uuid(),
  person_id: z.string().uuid(),
  scope: z.enum(LINE_SCOPES),
  pressed_at: z.number().int().positive(),
  name: z.string().trim().min(1).max(60),
});
type Press = z.infer<typeof PressSchema>;
type Outcome = "ok" | "closed" | "refused";

export interface LineAckSyncOptions {
  readonly api: NotifyApiService;
  readonly store: NotifyStore;
  readonly url: string;
  readonly token: string;
  readonly intervalMs?: number | undefined;
  readonly logger?: NotifyLogger | undefined;
}

/**
 * Asks the relay who pressed "รับทราบ" in LINE. Notify always asks; nothing outside can call in.
 * A press can only acknowledge an open incident of its own unit: it cannot close one or change rules.
 */
export class LineAckSync {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private state = "";

  constructor(private readonly opts: LineAckSyncOptions) {}

  start(): void {
    this.stop();
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.opts.intervalMs ?? 10_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async drain(): Promise<void> {
    await this.running;
  }

  runOnce(nowIso = new Date().toISOString()): Promise<void> {
    this.running ??= this.sync(nowIso)
      .catch(() => this.report("unreachable"))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async sync(nowIso: string): Promise<void> {
    const headers = { authorization: `Bearer ${this.opts.token}`, "content-type": "application/json" };
    const res = await fetch(this.opts.url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return this.report(res.status === 404 ? "old_relay" : `relay_${res.status}`);
    const body = (await res.json()) as { enabled?: unknown; acks?: unknown };
    if (body.enabled !== true) return this.report("not_enabled");
    const results: { incident_id: string; person_id: string; pressed_at: number; result: Outcome }[] = [];
    for (const raw of Array.isArray(body.acks) ? body.acks.slice(0, 50) : []) {
      const press = PressSchema.safeParse(raw);
      if (!press.success) continue;
      const { incident_id, person_id, pressed_at } = press.data;
      results.push({ incident_id, person_id, pressed_at, result: await this.apply(press.data, nowIso) });
    }
    if (results.length > 0) {
      const done = await fetch(`${this.opts.url}/done`, { method: "POST", headers, body: JSON.stringify({ results }), signal: AbortSignal.timeout(10_000) });
      if (!done.ok) return this.report(`relay_${done.status}`);
    }
    this.report("on");
  }

  private async apply(press: Press, nowIso: string): Promise<Outcome> {
    const inc = await this.opts.store.getIncidentById(press.incident_id);
    if (!inc || inc.scope !== press.scope || inc.trial) return "refused";
    // Trust the press time only while it fits between the opening and now.
    const at = press.pressed_at >= Date.parse(inc.opened_at ?? nowIso) && press.pressed_at <= Date.parse(nowIso) ? new Date(press.pressed_at).toISOString() : nowIso;
    const actorId = `LINE:${press.person_id}:${press.name}`;
    // The last answer may have been lost on the way back: do not record the same press twice.
    const known = await this.opts.store.listAcknowledgements([inc.id]);
    if (known.some((a) => a.actor_id === actorId && Date.parse(a.created_at) >= press.pressed_at)) return "ok";
    const res = await this.opts.api.acknowledgeIncident({
      actor: { id: actorId, role: "UNIT_LEAD", units: [press.scope] },
      incidentId: inc.id,
      actionNote: "กดรับทราบจาก LINE",
      nowIso: at,
    });
    if (res.status === 200) return "ok";
    return res.status === 409 ? "closed" : "refused";
  }

  private report(state: string): void {
    if (state === this.state) return;
    this.state = state;
    const logger = this.opts.logger ?? noopLogger;
    if (state === "on") logger.info("line_acks", { state });
    else logger.warn("line_acks", { state });
  }
}
