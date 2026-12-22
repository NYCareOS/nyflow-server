import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InMemoryNotifyStore, MockProviderAdapter, NotifyScheduler, type AlertIncident, type OutboxState } from "../src/index.js";

const NOW = "2027-04-01T00:00:00.000Z";
const OLD = "2026-12-01T00:00:00.000Z"; // 121 days before NOW
const RECENT = "2027-03-20T00:00:00.000Z"; // 12 days before NOW

function incident(id: string, state: AlertIncident["state"], at: string): AlertIncident {
  return {
    id, rule_id: "R1", scope: id, state, severity: "WARNING",
    breach_started_at: at, opened_at: at, acknowledged_at: null, recovery_started_at: null,
    resolved_at: state === "RESOLVED" ? at : null, resolution_reason: null,
    last_valid_observed_at: at, last_notified_at: at, data_stale: false,
  };
}

async function seed(store: InMemoryNotifyStore, id: string, state: AlertIncident["state"], at: string, outboxState: OutboxState) {
  await store.commitIncidentTransition({
    incident: incident(id, state, at),
    event: { id: `ev-${id}`, incident_id: id, event_type: "OPENED", metric_snapshot_ref: {}, rule_revision: 1, dedup_key: `dk-${id}`, created_at: at },
    outboxItems: [{
      id: `ob-${id}`, event_id: `ev-${id}`, route_id: "route", idempotency_key: `ik-${id}`, state: outboxState,
      attempts: 1, next_attempt_at: at, lease_until: null, lease_owner: null,
      payload: { text: "t", module: "MONITOR", severity: "WARNING", incident_id: id, event_type: "OPENED", dry_run: true },
    }],
  });
  await store.appendNotificationLog({ outbox_id: `ob-${id}`, attempt_no: 1, outcome: "ACCEPTED", provider_ref: null, error_category: null, attempted_at: at });
  await store.appendAcknowledgement({ incidentId: id, actorId: "a", actionNote: "n", createdAt: at });
}

describe("retention purge (90 days)", () => {
  it("removes finished history older than the cutoff and keeps recent, active and unfinished work", async () => {
    const store = new InMemoryNotifyStore();
    await seed(store, "old-done", "RESOLVED", OLD, "ACCEPTED_BY_PROVIDER");
    await seed(store, "old-retrying", "RESOLVED", OLD, "RETRY_WAIT");
    await seed(store, "old-still-open", "OPEN", OLD, "DEAD_LETTER");
    await seed(store, "recent", "RESOLVED", RECENT, "ACCEPTED_BY_PROVIDER");

    const logged: Record<string, unknown>[] = [];
    const scheduler = new NotifyScheduler({
      store, adapter: new MockProviderAdapter(), workerId: "t", retentionDays: 90,
      logger: { info: (_e, f) => logged.push(f ?? {}), warn() {}, error() {} },
    });
    await scheduler.runRetentionOnce(NOW);

    assert.deepEqual((await store.listOutbox()).map((o) => o.id).sort(), ["ob-old-retrying", "ob-recent"]);
    assert.deepEqual((await store.listNotificationLogs()).map((l) => l.outbox_id).sort(), ["ob-old-retrying", "ob-recent"]);
    assert.deepEqual((await store.listEvents()).map((e) => e.id).sort(), ["ev-old-retrying", "ev-recent"]);
    assert.deepEqual((await store.listIncidents()).map((i) => i.id).sort(), ["old-retrying", "old-still-open", "recent"]);
    assert.deepEqual(logged[0], {
      days: 90, cutoffIso: "2027-01-01T00:00:00.000Z", logs: 2, outbox: 2, events: 2, acknowledgements: 3, incidents: 1,
    });

    await scheduler.runRetentionOnce(NOW); // idempotent: nothing more to remove
    assert.deepEqual(logged[1], { days: 90, cutoffIso: "2027-01-01T00:00:00.000Z", logs: 0, outbox: 0, events: 0, acknowledgements: 0, incidents: 0 });
  });

  it("does nothing when retention is off", async () => {
    const store = new InMemoryNotifyStore();
    await seed(store, "old-done", "RESOLVED", OLD, "ACCEPTED_BY_PROVIDER");
    await new NotifyScheduler({ store, adapter: new MockProviderAdapter(), workerId: "t", retentionDays: 0 }).runRetentionOnce(NOW);
    assert.equal((await store.listOutbox()).length, 1);
  });
});
