import test from "node:test";
import assert from "node:assert/strict";
import { parseHHMM, diffMinutes, statsOf, pass120Of, aggregateJourney, buildJourney, JOURNEY_WORDS } from "../nyflow-insight/app/journey.mjs";
import { assertAggregate, wordsFor } from "../nyflow-insight/app/report.mjs";

test("parseHHMM handles int(4), varchar(4), colon format and rejects invalid values", () => {
  assert.equal(parseHHMM(830), 510);
  assert.equal(parseHHMM("0830"), 510);
  assert.equal(parseHHMM("8:30"), 510);
  assert.equal(parseHHMM("08:30:45"), 510);
  assert.equal(parseHHMM(2359), 1439);
  assert.equal(parseHHMM(0), null);
  assert.equal(parseHHMM("0000"), null);
  assert.equal(parseHHMM(""), null);
  assert.equal(parseHHMM(null), null);
  assert.equal(parseHHMM(1075), null); // 75 minutes invalid
  assert.equal(parseHHMM(2400), null);
  assert.equal(parseHHMM("bad"), null);
});

test("diffMinutes handles explicit dates, overnight rollover, and rejects negatives or >480m outliers", () => {
  assert.equal(diffMinutes("2026-12-23", 830, "2026-12-23", 915), 45);
  // Cross-midnight with explicit dates (e.g. ER lab sent 23:40, approved 00:15 next day)
  assert.equal(diffMinutes("2026-12-22", 2340, "2026-12-23", "0015"), 35);
  // Cross-midnight without explicit endDate (23:30 -> 00:20 = 50 min)
  assert.equal(diffMinutes("2026-12-22", 2330, null, 20), 50);
  // Negative during daytime rejected
  assert.equal(diffMinutes("2026-12-23", 1030, "2026-12-23", 1015), null);
  // Outlier > 480 min rejected
  assert.equal(diffMinutes("2026-12-23", 800, "2026-12-23", 1700), null);
});

test("statsOf enforces n<5 suppression and emits only Median/P25/P75/IQR/P80 (never P90/P95)", () => {
  assert.deepEqual(statsOf([]), { n: 0, med: null, p25: null, p75: null, iqr: null, p80: null });
  for (let k = 1; k <= 4; k++) {
    assert.deepEqual(statsOf(Array.from({ length: k }, (_, i) => (i + 1) * 10)), {
      n: -1, med: null, p25: null, p75: null, iqr: null, p80: null,
    });
  }
  const s = statsOf([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(s.n, 10);
  assert.equal(s.med, 55);
  assert.equal(s.p25, 33);
  assert.equal(s.p75, 78);
  assert.equal(s.iqr, 45);
  assert.equal(s.p80, 82);
  assert.equal("p90" in s, false);
  assert.equal("p95" in s, false);
});

function makeOpdRows() {
  const rows = [];
  // 10 OPD no_dx visits at 08:00 (reg->hx 20m, hx->dr 30m, reg->dr 50m, reg->rx 55m)
  for (let i = 0; i < 10; i++) {
    rows.push({
      vstdttm: "2026-12-23 08:00", cln: "10100", ovstost: 1,
      nrxtime: 820, drxtime: 850, dr_srvdttm: "2026-12-23 08:50",
      has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-23 08:55",
    });
  }
  // 10 OPD lab_only visits at 09:00: 6 have 2-min lbbk (0-4m), 4? make 5 have 2-min and 5 have 30-min so both groups >=5
  for (let i = 0; i < 10; i++) {
    const fast = i < 5;
    rows.push({
      vstdttm: "2026-12-23 09:00", cln: "10100", ovstost: 1,
      nrxtime: 920, drxtime: 1030, dr_srvdttm: "2026-12-23 10:30",
      has_lab: 1, lab_senddate: "2026-12-23", lab_sendtime: 925,
      lab_srvdate: "2026-12-23", lab_srvtime: fast ? 958 : 930,
      lab_approvedate: "2026-12-23", lab_approvetime: "1000",
      has_xr: 0, rx_prtdttm: "2026-12-23 10:35",
    });
  }
  // 3 OPD xr_only visits at 11:00 -> MUST be suppressed (<5)
  for (let i = 0; i < 3; i++) {
    rows.push({
      vstdttm: "2026-12-23 11:00", cln: "10100", ovstost: 1,
      nrxtime: 1110, drxtime: 1150, dr_srvdttm: "2026-12-23 11:50",
      has_lab: 0, has_xr: 1, xr_rqttime: 1115, xr_xrytime: 1135,
      rx_prtdttm: "2026-12-23 11:55",
    });
  }
  // 6 ER visits at 14:00 (retrospective flag must be true, labDeltaHx must be null)
  for (let i = 0; i < 6; i++) {
    rows.push({
      vstdttm: "2026-12-23 14:00", cln: "20100", ovstost: 1,
      nrxtime: 1405, drxtime: 1510, dr_srvdttm: "2026-12-23 15:10",
      has_lab: 0, has_xr: 0, rx_prtdttm: "2026-12-23 15:15",
    });
  }
  return rows;
}

test("aggregateJourney suppresses <5 cells, separates lab 0-4m vs >=5m, flags ER retrospective, and passes Zero-PII gate", () => {
  const res = aggregateJourney(makeOpdRows(), {
    from: "2026-12-23", until: "2026-12-23",
    capabilities: { hasTimeCols: true, hasLabDates: true, hasXrReq: true },
  });

  // Zero-PII privacy gate must pass
  const allowed = new Set([...wordsFor([{ code: "02", label: "Ward1", beds: 40 }]), ...JOURNEY_WORDS]);
  assert.doesNotThrow(() => assertAggregate(res, allowed));

  // Verify privacy gate blocks any leaked HN/VN/name
  assert.throws(() => assertAggregate({ ...res, leakedHn: "690123456" }, allowed), { code: "PRIVACY_GATE" });

  const opd = res.clinics.find(c => c.id === "10100");
  assert.equal(opd.n, 23);
  assert.equal(opd.erRetrospective, false);

  // Route comparison: no_dx (hxToDr=30) vs lab_only (hxToDr=70) -> delta = +40 min
  const noDx = opd.routes.find(r => r.id === "no_dx");
  const labOnly = opd.routes.find(r => r.id === "lab_only");
  const xrOnly = opd.routes.find(r => r.id === "xr_only");
  assert.equal(noDx.n, 10);
  assert.equal(noDx.hxToDr.med, 30);
  assert.equal(labOnly.n, 10);
  assert.equal(labOnly.hxToDr.med, 70);
  assert.equal(labOnly.dxAtToDr.med, 30); // 10:00 -> 10:30
  assert.equal(opd.bottlenecks.labDeltaHx, 40);
  assert.equal(opd.bottlenecks.postLabMed, 30);

  // Small-cell suppression for xr_only (n=3 -> -1, all percentiles null)
  assert.equal(xrOnly.n, -1);
  assert.equal(xrOnly.regToDr.n, -1);
  assert.equal(xrOnly.regToDr.med, null);
  assert.equal(opd.flow.routes.xr_only, -1);
  // Hour 11 has only 3 visits -> suppressed
  const h11 = opd.heatmap.find(h => h.h === 11);
  assert.equal(h11.n, -1);
  assert.equal(h11.regToDr.med, null);

  // Lab 0-4m separation: 5 fast (2m) + 5 normal (30m) = 50% in 0-4m, geFive median = 30m
  assert.equal(opd.lab.total, 10);
  assert.equal(opd.lab.zeroToFour, 5);
  assert.equal(opd.lab.pctZeroToFour, 50);
  assert.equal(opd.lab.geFive.med, 30);

  // ER retrospective flag
  const er = res.clinics.find(c => c.id === "20100");
  assert.equal(er.erRetrospective, true);
  assert.equal(er.bottlenecks.labDeltaHx, null);
});

test("buildJourney falls back gracefully to v1.1.0 base SQL on column permission error", async () => {
  let calls = 0;
  const skipped = [];
  const fakeQ = async (sql) => {
    calls += 1;
    if (calls === 1) {
      assert.match(sql, /nrxtime/);
      throw Object.assign(new Error("SELECT command denied for column 'nrxtime'"), { code: "ER_COLUMNACCESS_DENIED_ERROR" });
    }
    assert.doesNotMatch(sql, /nrxtime/);
    return Array.from({ length: 6 }, () => ({
      vstdttm: "2026-12-23 09:00", cln: "10100", ovstost: 1,
      dr_srvdttm: "2026-12-23 10:15", has_lab: 1, lab_approvetime: "0945",
      has_xr: 0, xr_xrytime: null, rx_prtdttm: "2026-12-23 10:20",
    }));
  };

  const out = await buildJourney(fakeQ, "2026-12-23", "2026-12-24", (part) => skipped.push(part));
  assert.equal(calls, 2);
  assert.deepEqual(skipped, ["journey_full"]);
  assert.equal(out.capabilities.hasTimeCols, false);
  const opd = out.clinics.find(c => c.id === "10100");
  assert.equal(opd.n, 6);
  // Fallback regToDr uses dr_srvdttm (75 min) and dxAtToDr uses approvetime->dr_srvdttm (30 min) and regToRx uses prtdttm (80 min)
  assert.equal(opd.overall.regToDr.med, 75);
  assert.equal(opd.overall.dxAtToDr.med, 30);
  assert.equal(opd.overall.regToRx.med, 80);
});

const mins = (pass, over) => [...Array(pass).fill(60), ...Array(over).fill(150)];

test("pass120Of enforces n<5 suppression, whole-number percent and 1-4 bounds", () => {
  assert.deepEqual(pass120Of([]), { pct: null, bound: 0, over: 0 });
  assert.deepEqual(pass120Of(mins(2, 2)), { pct: null, bound: 0, over: -1 });
  assert.deepEqual(pass120Of(mins(60, 0)), { pct: 100, bound: 0, over: 0 });
  assert.deepEqual(pass120Of(mins(0, 6)), { pct: 0, bound: 0, over: 6 });
  assert.deepEqual(pass120Of(mins(59, 1)), { pct: 93, bound: 1, over: -1 }); // เดิมส่ง 98.3
  assert.deepEqual(pass120Of(mins(2, 38)), { pct: 10, bound: -1, over: -2 });
  assert.deepEqual(pass120Of(mins(5, 1)), { pct: null, bound: 0, over: -2 });
  assert.deepEqual(pass120Of(mins(10, 5)), { pct: 67, bound: 0, over: 5 });
  assert.deepEqual(pass120Of([...mins(10, 0), 120, ...mins(0, 5)]), { pct: 69, bound: 0, over: 5 });
  assert.equal(pass120Of(mins(1995, 5)).pct, 99); // ไม่ปัดเป็น 100% ทั้งที่มีคนเกิน
  assert.equal(pass120Of(mins(5, 1995)).pct, 1);
});

test("pass120Of output never tells which 1-4 count is hidden, and always passes the privacy gate", () => {
  for (let n = 5; n <= 400; n++) {
    const seen = new Map();
    for (let over = 0; over <= n; over++) {
      const out = pass120Of(mins(n - over, over));
      assert.doesNotThrow(() => assertAggregate(out, new Set()), `n=${n} over=${over}`);
      if (out.bound > 0) assert.ok((n - over) / n >= out.pct / 100);
      if (out.bound < 0) assert.ok((n - over) / n <= out.pct / 100);
      const k = JSON.stringify(out);
      seen.set(k, [...(seen.get(k) || []), over]);
    }
    for (const overs of seen.values()) {
      const small = overs.some(o => (o > 0 && o < 5) || (n - o > 0 && n - o < 5));
      if (small) assert.ok(overs.length >= 4, `n=${n} เดาได้: ${overs}`);
    }
  }
});

test("a full Journey report with uneven pass rates passes the privacy gate", () => {
  const allowed = new Set([...wordsFor([]), ...JOURNEY_WORDS]);
  for (const late of [1, 2, 4, 5, 7, 30, 56, 58]) {
    const rows = Array.from({ length: 59 }, (_, i) => ({
      vstdttm: "2026-12-23 08:00", cln: ["10100", "c0100", "20100"][i % 3], ovstost: 1,
      nrxtime: 820, drxtime: i < late ? 1030 : 900, has_lab: i % 2, has_xr: 0,
    }));
    const res = aggregateJourney(rows, { from: "2026-12-23", until: "2026-12-23", capabilities: { hasTimeCols: true } });
    assert.doesNotThrow(() => assertAggregate(res, allowed), `late=${late}`);
  }
});

test("buildJourney rethrows fatal database connection errors", async () => {
  const fatalQ = async () => { throw Object.assign(new Error("lost connection"), { fatal: true, code: "PROTOCOL_CONNECTION_LOST" }); };
  await assert.rejects(() => buildJourney(fatalQ, "2026-12-23", "2026-12-24"), { fatal: true });
});
