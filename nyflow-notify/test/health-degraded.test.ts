import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import {
  InMemoryNotifyStore,
  MockProviderAdapter,
  NotifyApiService,
  NotifyScheduler,
  createNotifyHttpServer,
  createTokenResolver,
  mapNyflowServerToSnapshots,
} from "../src/index.js";

describe("/health reports a stalled data source", () => {
  it("turns degraded after two cycles of source problems and back to ok when data flows", async () => {
    let data = "network";
    const store = new InMemoryNotifyStore();
    const adapter = new MockProviderAdapter();
    const scheduler = new NotifyScheduler({
      store,
      adapter,
      workerId: "t",
      collector: {
        async collect(nowIso) {
          const ok = data === "ok";
          return mapNyflowServerToSnapshots({
            health: { web: "ok", data, fetchedAt: "2026-12-21 08:00" },
            data: { status: { fetchedAt: "2026-12-21 08:00", stale: false, stopped: false, error: ok ? null : data }, today: { clin: [], ward: { used: 0, rows: [] }, missing: [], balanced: true } },
            nowIso,
          });
        },
      },
    });
    const server = createNotifyHttpServer({
      api: new NotifyApiService(store, adapter),
      store,
      scheduler,
      resolveActor: createTokenResolver([]),
      adapterMode: "mock",
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
    const status = async () => {
      const res = await fetch(url);
      assert.equal(res.status, 200);
      return ((await res.json()) as { status: string }).status;
    };
    try {
      assert.equal(await status(), "ok");
      await scheduler.runCollectOnce("2026-12-21T03:00:00Z");
      assert.equal(await status(), "ok");
      await scheduler.runCollectOnce("2026-12-21T03:01:00Z");
      assert.equal(await status(), "degraded");
      data = "ok";
      await scheduler.runCollectOnce("2026-12-21T03:02:00Z");
      assert.equal(await status(), "ok");
    } finally {
      server.close();
    }
  });
});
