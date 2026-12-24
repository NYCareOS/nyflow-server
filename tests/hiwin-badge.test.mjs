// ป้ายสถานะ HiWin (public/hiwin.js) กับ DOM จำลอง
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const code = read("nyflow-insight/app/public/hiwin.js");
const now = "2026-12-22 11:00";
async function badge(hiwin, page = "figures", ok = true) {
  const box = { textContent: "", className: "", setAttribute() {} }, asked = [];
  const document = { currentScript: { dataset: { src: "/health", page } }, getElementById: () => box, createElement: () => ({}), head: { append() {} } };
  const fetch = async u => { asked.push(u); if (ok === "cut") throw Error("x"); return { ok, json: async () => ({ hiwin }) }; };
  vm.runInNewContext(code, { document, fetch, AbortSignal, setTimeout() {} });
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(asked, ["/health"]);
  return [box.className, box.textContent];
}

test("สี ข้อความ และเวลาของแต่ละสถานะ", async () => {
  assert.deepEqual(await badge({ state: "ok", at: "2026-12-22 10:59", now }), ["ok", "HiWin ปกติ · ดึงล่าสุด 10:59"]);
  assert.deepEqual(await badge({ state: "ok", at: "2026-12-22 10:59", now, demo: true }, "link"), ["ok", "HiWin จำลอง ปกติ · ตรวจล่าสุด 10:59"]);
  assert.deepEqual(await badge({ state: "late", at: "2026-12-22 08:50", now }), ["warn", "HiWin ข้อมูลอาจล่าช้า · รายการล่าสุด 08:50"]);
  assert.deepEqual(await badge({ state: "late", at: null, now }), ["warn", "HiWin ข้อมูลอาจล่าช้า · ไม่พบรายการล่าสุด"]);
  assert.equal((await badge({ state: "partial", at: "2026-12-22 10:59", now }))[0], "warn");
  assert.deepEqual(await badge({ state: "down", at: "2026-12-22 08:40", now }), ["bad", "ต่อ HiWin ไม่ได้ · ตัวเลขที่เห็นเป็นของ 08:40"]);
  assert.deepEqual(await badge({ state: "down", at: null, now }), ["bad", "ต่อ HiWin ไม่ได้ · ยังไม่เคยต่อได้ตั้งแต่เปิดระบบ"]);
  assert.deepEqual(await badge({ state: "waiting", at: null, now }), ["", "HiWin กำลังรอข้อมูลรอบแรก"]);
});
test("เวลาที่ไม่ใช่ของวันนี้บอกวันที่ และหน้าที่ไม่มีตัวเลขไม่พูดถึงตัวเลข", async () => {
  assert.deepEqual(await badge({ state: "down", at: "2026-12-21 23:40", now }, "board"), ["bad", "ต่อ HiWin ไม่ได้ · ต่อได้ล่าสุด 21 ธ.ค. 23:40"]);
});
test("เครื่องกลางไม่ตอบ ไม่โทษ HiWin และไม่มีทางเป็นเขียว", async () => {
  for (const out of [await badge({}, "link", false), await badge({}, "link", "cut")]) assert.deepEqual(out, ["", "ติดต่อเครื่องกลาง NYFlow ไม่ได้ · ไม่ทราบสถานะ HiWin"]);
  for (const x of [undefined, {}, { state: "toString" }]) assert.deepEqual(await badge(x), ["", "ไม่ทราบสถานะ HiWin"]);
});
test("ทุกหน้ามีป้ายเดียว และสองระบบใช้สคริปต์เดียวกัน", () => {
  assert.equal(read("nyflow-link/app/hiwin.js"), code);
  const pages = ["index", "journey", "boxes", "overview"].map(p => [`nyflow-insight/app/public/${p}.html`, "/health"])
    .concat(["triage.html", "cards.html", "summary.html", "staff.html", "server.py"].map(p => ["nyflow-link/app/" + p, "/api/health"]));
  for (const [p, src] of pages) {
    const html = read(p);
    assert.equal(html.split('<span id="hiwin"></span>').length, 2, p);
    assert.equal(html.split(`<script src="/hiwin.js" data-src="${src}" data-page="`).length, 2, p);
    assert.ok(html.indexOf('id="hiwin"') < html.indexOf('src="/hiwin.js"'), p);
  }
});
