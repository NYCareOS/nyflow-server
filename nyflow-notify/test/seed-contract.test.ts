import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mapNyflowServerToSnapshots } from "../src/index.js";

// The scheduler only fires a rule when rule.metric_key and rule.scope equal the
// collector snapshot's metric_key and scope, so the seeded SQL rows must match.
const seed = readFileSync(new URL("../db/migrations/002_seed_mvp_rules.up.sql", import.meta.url), "utf8");

function seededRule(id: string): { metricKey: string; scope: string } {
  const m = seed.match(new RegExp(`'${id}',\\s*'[A-Z]+',\\s*'[^']*',\\s*'([a-z_]+)',\\s*'([A-Z]+)'`));
  assert.ok(m, `seed row ${id} not found`);
  return { metricKey: m[1]!, scope: m[2]! };
}

describe("seed rules match collector snapshots", () => {
  it("MON-001 seed row matches the monitor snapshot and has a route", () => {
    const bundle = mapNyflowServerToSnapshots({ health: null, data: null, nowIso: "2026-12-21T01:00:00Z" });
    const rule = seededRule("MON-001");
    const snap = bundle.snapshots.find((s) => s.metric_key === rule.metricKey && s.scope === rule.scope);
    assert.ok(snap, `no snapshot for ${rule.metricKey}:${rule.scope}`);
    assert.ok(snap.value !== null && snap.value >= 90, "unreachable server must cross the 90 s threshold");
    assert.match(seed, new RegExp(`'rt-sandbox-[a-z]+',\\s*'ch-mock-sandbox',\\s*'${rule.scope}'`));
  });

  it("INS-002 seed row matches the bed snapshot", () => {
    const bundle = mapNyflowServerToSnapshots({ health: null, data: null, nowIso: "2026-12-21T01:00:00Z" });
    const rule = seededRule("INS-002");
    assert.ok(bundle.snapshots.some((s) => s.metric_key === rule.metricKey && s.scope === rule.scope));
  });
});
