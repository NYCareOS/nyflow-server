import test from "node:test";
import assert from "node:assert/strict";
import { parseHHMM, diffMinutes, statsOf, aggregateJourney, buildJourney, JOURNEY_WORDS } from "../nyflow-insight/app/journey.mjs";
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

test("aggregateJourney suppresses <5 cells, separates lab 0-4m vs >=5m, flags ER retrospective, and passes Zero-PII gate", async () => {
  const res = await aggregateJourney(makeOpdRows(), {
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
  // 23 - 10 - 10 จะได้กลุ่ม X-ray 3 คนพอดี จึงต้องซ่อนจำนวนของอีกกลุ่มหนึ่งด้วย แต่เวลายังแสดงได้
  assert.equal(noDx.n, -2);
  assert.equal(opd.flow.routes.no_dx, -2);
  assert.equal(noDx.hxToDr.med, 30);
  assert.equal(labOnly.n, 10);
  assert.equal(labOnly.hxToDr.med, 70);
  assert.equal(labOnly.dxAtToDr.med, 30); // 10:00 -> 10:30
  assert.equal(opd.bottlenecks.labDeltaHx, 40);
  assert.equal(opd.bottlenecks.postLabMed, 30);

  // Small-cell suppression for xr_only (n=3 -> -1, all percentiles null)
  assert.equal(xrOnly.n, -1);
  assert.equal("n" in xrOnly.regToDr, false); // จำนวนที่มีเวลาไม่ส่งออก เอาไปลบหากลุ่มเล็กได้
  assert.equal(xrOnly.regToDr.med, null);
  assert.equal(opd.flow.routes.xr_only, -1);
  // Hour 11 has only 3 visits -> suppressed
  const h11 = opd.heatmap.find(h => h.h === 11);
  assert.equal(h11.n, -1);
  assert.equal(opd.heatmap.find(h => h.h === 8).n, -2); // ไม่ให้ลบรายชั่วโมงแล้วได้ 3
  assert.equal(h11.regToRx.med, null);

  // Lab 0-4m separation: 5 fast (2m) + 5 normal (30m) = 50% in 0-4m, geFive median = 30m
  assert.equal(opd.lab.total, 10);
  assert.deepEqual(opd.lab.zeroToFour, { pct: 50, bound: 0, hid: false });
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

test("a full Journey report with uneven pass rates passes the privacy gate", async () => {
  const allowed = new Set([...wordsFor([]), ...JOURNEY_WORDS]);
  for (const late of [1, 2, 4, 5, 7, 30, 56, 58]) {
    const rows = Array.from({ length: 59 }, (_, i) => ({
      vstdttm: "2026-12-23 08:00", cln: ["10100", "c0100", "20100"][i % 3], ovstost: 1,
      nrxtime: 820, drxtime: i < late ? 1030 : 900, has_lab: i % 2, has_xr: 0,
    }));
    const res = await aggregateJourney(rows, { from: "2026-12-23", until: "2026-12-23", capabilities: { hasTimeCols: true } });
    assert.doesNotThrow(() => assertAggregate(res, allowed), `late=${late}`);
  }
});

test("buildJourney rethrows fatal database connection errors", async () => {
  const fatalQ = async () => { throw Object.assign(new Error("lost connection"), { fatal: true, code: "PROTOCOL_CONNECTION_LOST" }); };
  await assert.rejects(() => buildJourney(fatalQ, "2026-12-23", "2026-12-24"), { fatal: true });
});

test("buildJourney ใช้นิยามนัดเดียวกับหน้า /details และไม่แตะตารางนัดเมื่อหน้านั้นอ่านไม่ได้", async () => {
  const seen = [], q = async sql => { seen.push(sql); return []; };
  await buildJourney(q, "2026-12-23", "2026-12-24");
  assert.match(seen[0], /EXISTS\(SELECT 1 FROM oapp a WHERE a\.hn=o\.hn AND a\.fudate=DATE\(o\.vstdttm\) AND a\.vstdate<a\.fudate\) AS is_appt/);
  await buildJourney(q, "2026-12-23", "2026-12-24", () => {}, { days: ["2026-12-23"], clin: [], out: null, lab: null, xr: null, rx: null, appt: null, total: {} }).catch(() => {});
  assert.doesNotMatch(seen[1], /oapp|is_appt/);
});

test("ER: เวลาพยาบาลไม่ถูกใช้แทนแพทย์ตรวจเสร็จ และนับแยกว่ามีบันทึกแพทย์หรือไม่", async () => {
  const rows = (cln, extra) => Array.from({ length: 16 }, (_, i) => ({ vstdttm: "2026-12-23 09:00", cln, ovstost: 1, has_lab: 1, lab_approvetime: "0910", has_xr: 0, dr_srvdttm: "2026-12-23 09:12", dr_rows: i < 6 ? 2 : 0, ...extra }));
  const run = async list => (await aggregateJourney(list, { from: "2026-12-23", until: "2026-12-23" })).clinics;
  const er = (await run(rows("20100", {}))).find(c => c.id === "20100");
  assert.equal(er.overall.regToDr.med, null, "ไม่มี drxtime ต้องว่าง ไม่ใช่ 12 นาทีจากแถวแรกใน ovstdr");
  assert.equal(er.overall.dxAtToDr.med, null);
  assert.deepEqual(er.drRecord, { yes: 6, no: 10 });
  const full = (await run(rows("20100", { nrxtime: 905, drxtime: 940 }))).find(c => c.id === "20100");
  assert.equal(full.overall.regToDr.med, 40, "ใช้ drxtime ทุกราย ทั้งที่มีและไม่มีบันทึกแพทย์");
  assert.equal((await run(rows("20100", { dr_rows: undefined }))).find(c => c.id === "20100").drRecord, null, "ไม่รู้ต้องไม่นับเป็นไม่มี");
  const opd = (await run(rows("10100", {}))).find(c => c.id === "10100");
  assert.equal(opd.overall.regToDr.med, 12);
  assert.equal(opd.drRecord, null);
});

test("ER: ผลเช็กว่าเวลาตรวจเสร็จตรงกับบันทึกของใคร", async () => {
  const mk = (n, dr_rows, dr_same, nr_same, drxtime = 940) => Array.from({ length: n }, () => ({ vstdttm: "2026-12-23 09:00", cln: "20100", ovstost: 1, has_lab: 0, has_xr: 0, nrxtime: 905, drxtime, dr_rows, dr_same, nr_same }));
  const run = async list => (await aggregateJourney(list, { from: "2026-12-23", until: "2026-12-23" })).clinics.find(c => c.id === "20100");
  const er = await run([...mk(10, 1, 1, 0), ...mk(11, 2, 0, 1), ...mk(12, 1, 1, 1), ...mk(13, 1, 0, 0), ...mk(14, 1, 0, 0, null), ...mk(20, 0, 0, 1), ...mk(21, 0, 0, 0), ...mk(22, 0, 0, 0, 0)]);
  assert.deepEqual(er.drRecord, { yes: 60, no: 63 });
  assert.deepEqual(er.stamp, { yes: { dr: 10, nr: 11, both: 12, neither: 13, noTime: 14 }, no: { nr: 20, neither: 21, noTime: 22 } });
  assert.equal((await run([...mk(10, 1, 1, 0), ...mk(1, 1, undefined, undefined)])).stamp, null, "อ่านไม่ได้ต้องไม่นับเป็นไม่ตรง");
  const small = await run([...mk(10, 1, 1, 0), ...mk(20, 0, 0, 1), ...mk(2, 0, 0, 0)]);
  assert.equal(small.stamp.no.neither, -1);
  assert.ok(small.stamp.no.nr === -2 || small.drRecord.no === -2, "กลุ่ม 2 ครั้งต้องลบย้อนหาไม่ได้");
});
