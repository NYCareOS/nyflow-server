import { it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryNotifyStore } from "../src/store.js";
import { NotifyApiService } from "../src/api.js";
import { LineAckSync } from "../src/lineAcks.js";
import { SandboxWebhookAdapter } from "../src/sandboxAdapter.js";
import type { AlertIncident } from "../src/types.js";

const uuid = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const OPENED = "2027-01-05T03:00:00.000Z", NOW = "2027-01-05T03:10:00.000Z", PRESSED = Date.parse("2027-01-05T03:05:00.000Z");
const incident = (n: number, over: Partial<AlertIncident> = {}): AlertIncident => ({
  id: uuid(n), rule_id: `R${n}`, scope: "IPD", state: "OPEN", severity: "WARNING", breach_started_at: OPENED, opened_at: OPENED, acknowledged_at: null,
  recovery_started_at: null, resolved_at: null, resolution_reason: null, last_valid_observed_at: null, last_notified_at: null, data_stale: false, ...over,
});
const press = (n: number, over = {}) => ({ incident_id: uuid(n), person_id: uuid(9), scope: "IPD", pressed_at: PRESSED, name: "แนน สมมติ", ...over });

async function setup(t: { after(fn: () => void): void }) {
  const store = new InMemoryNotifyStore();
  const api = new NotifyApiService(store);
  const relay = { acks: [] as unknown[], done: [] as { result: string }[], failDone: false, sent: [] as Record<string, unknown>[] };
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c)).on("end", () => {
      if (req.headers.authorization !== "Bearer t") res.statusCode = 401;
      else if (req.url === "/acks/done") { if (relay.failDone) res.statusCode = 502; else relay.done = JSON.parse(data).results; }
      else if (req.url === "/send") { relay.sent.push(JSON.parse(data)); return res.end('{"id":"r1"}'); }
      res.end(JSON.stringify({ enabled: true, acks: relay.acks }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { store, api, relay, base, sync: new LineAckSync({ api, store, url: `${base}/acks`, token: "t" }) };
}

it("a press in LINE acknowledges the incident with the person's name and press time", async (t) => {
  const { store, api, relay, sync } = await setup(t);
  await store.upsertIncident(incident(1));
  relay.acks = [press(1)];
  relay.failDone = true;
  await sync.runOnce(NOW);
  relay.failDone = false;
  await sync.runOnce(NOW); // the confirmation was lost once
  assert.deepEqual(relay.done.map((d) => d.result), ["ok"]);
  assert.equal((await store.listAcknowledgements([uuid(1)])).length, 1, "recorded once");
  const list = await api.listIncidents({ id: "x", role: "EXECUTIVE" });
  assert.ok("data" in list);
  assert.equal(list.data[0]?.state, "ACKNOWLEDGED");
  assert.equal(list.data[0]?.acknowledged_at, new Date(PRESSED).toISOString());
  assert.equal(list.data[0]?.acknowledged_by, `LINE:${uuid(9)}:แนน สมมติ`);
});

it("a press can never close an incident, reach another unit, or touch a trial or finished one", async (t) => {
  const { store, relay, sync } = await setup(t);
  await store.upsertIncident(incident(1, { scope: "ER" }));
  await store.upsertIncident(incident(2, { trial: true }));
  await store.upsertIncident(incident(3, { state: "RESOLVED", resolved_at: NOW }));
  relay.acks = [press(1), press(1, { scope: "ER" }), press(2), press(3), press(4), press(3, { name: "" }), "junk"];
  await sync.runOnce(NOW);
  assert.deepEqual(relay.done.map((d) => d.result), ["refused", "refused", "closed", "refused"]);
  assert.deepEqual((await store.listIncidents()).map((i) => i.acknowledged_at), [null, null, null]);
});

it("a press time outside the incident is replaced by the time it was received", async (t) => {
  const { store, relay, sync } = await setup(t);
  await store.upsertIncident(incident(1));
  relay.acks = [press(1, { pressed_at: Date.parse(NOW) + 3_600_000 })];
  await sync.runOnce(NOW);
  assert.equal((await store.getIncidentById(uuid(1)))?.acknowledged_at, NOW);
});

it("keeps the Flex card and requests the button only for an open incident with LINE acknowledgment on", async (t) => {
  const { store, relay, base } = await setup(t);
  await store.upsertIncident(incident(1));
  await store.upsertIncident(incident(2, { state: "RESOLVED", resolved_at: NOW }));
  await store.saveRoute({ id: "r", channel_id: "c", unit: "IPD", severity_filter: ["WARNING"], destination_ref: "sandbox:t", approved_by: null, sandbox: true, enabled: true });
  const flex = {
    type: "flex", altText: "เตียงใกล้เต็ม",
    contents: { type: "bubble", body: { type: "box", layout: "vertical", contents: [{ type: "text", text: "หอผู้ป่วยใน (IPD)" }] } },
  } as const;
  for (const [lineAck, id] of [[false, 1], [true, 1], [true, 2]] as const) {
    const adapter = new SandboxWebhookAdapter({ store, endpointUrl: `${base}/send`, bearerToken: "t", allowLocalHttp: true, lineAck });
    await adapter.send({
      routeId: "r", idempotencyKey: `k-${lineAck}-${id}`,
      payload: { text: flex.altText, flex, module: "INSIGHT", severity: "WARNING", incident_id: uuid(id), event_type: "OPENED", dry_run: false },
    });
  }
  assert.deepEqual(relay.sent.map((s) => s.ack_scope), [undefined, "IPD", undefined]);
  for (const sent of relay.sent) assert.deepEqual(sent.flex, flex);
});
