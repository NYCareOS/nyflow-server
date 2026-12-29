// เรียกจาก import-run.py: ใช้หน้า /boxes แบบที่ IT ใช้จริง ข้อมูลสมมติเท่านั้น
const { chromium } = require(process.argv[2]), assert = require("assert"), path = require("path"), c = JSON.parse(require("fs").readFileSync(process.argv[3]));
(async () => {
  const b = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
  const page = async (w, h, username, password) => { const x = await b.newContext({ viewport: { width: w, height: h }, ignoreHTTPSErrors: true, httpCredentials: { username, password } }), p = await x.newPage(); p.errs = []; p.on("pageerror", e => p.errs.push(e.message)); p.on("console", m => m.type() === "error" && p.errs.push(m.text())); return p; };
  const shot = (p, n) => p.screenshot({ path: path.join(c.shots, n + ".png") }), flat = async p => assert(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1 && await p.evaluate(() => { const d = document.querySelector("#dlg"); return !d.open || d.scrollWidth <= d.clientWidth + 1; }), "overflow");
  try {
    const v = await page(1280, 900, "rx", c.vpw); await v.goto(c.base + "/boxes"); await v.waitForFunction(() => !document.querySelector("#sum").textContent.includes("กำลังโหลด")); assert(!await v.locator("#imp").isVisible(), "ห้องยาต้องไม่เห็นปุ่ม");
    for (const [w, h, tag] of [[1280, 900, "desktop"], [390, 844, "mobile"]]) {
      const p = await page(w, h, c.user, c.pw), d = p.locator("#dlg"), head = t => p.waitForFunction(t => document.querySelector("#dt").textContent.startsWith(t), t);
      await p.goto(c.base + "/boxes"); await p.click("#imp"); await flat(p); await shot(p, tag + "-1-pick");
      await d.getByText("ตรวจไฟล์", { exact: true }).click(); assert.equal(await p.locator("#de").innerText(), "เลือกไฟล์ก่อน");
      await p.setInputFiles("#ffiles", c.bad); await d.getByText("ตรวจไฟล์", { exact: true }).click(); await p.waitForFunction(() => document.querySelector("#de").textContent.includes("ไม่ใช่ไฟล์สแกน")); await shot(p, tag + "-1b-wrong-file");
      p.errs.length = 0; // 400 ข้างบนตั้งใจ
      await p.setInputFiles("#ffiles", c.files); await d.getByText("ตรวจไฟล์", { exact: true }).click(); await head("ผลตรวจ 5 วัน"); await flat(p); await shot(p, tag + "-2-review");
      const s = await d.innerText(); assert(s.includes("ใหม่เกินไป") && s.includes("เก่ากว่า 366 วัน") && s.includes("1–4") && s.includes("ข้าม 2 แถว") && !/undefined|null|NaN/.test(s), s);
      await p.waitForTimeout(5500); assert((await p.locator("#dt").innerText()).startsWith("ผลตรวจ"), "โหลดสถานะรอบใหม่ต้องไม่ล้างหน้าต่าง");
      await d.getByText("บันทึก 5 วัน", { exact: true }).click(); await head("บันทึกแล้ว 5 วัน"); await flat(p); await shot(p, tag + "-3-saved");
      await d.getByText("เสร็จ", { exact: true }).click(); await p.locator("#sets .set button").first().waitFor(); await p.locator("#sets").scrollIntoViewIfNeeded(); await flat(p); await shot(p, tag + "-4-history");
      if (tag === "desktop") { // ยกเลิกแล้วรอบมือถือนำเข้าใหม่
        await p.locator("#sets .set button").first().click(); await shot(p, tag + "-5-undo"); await d.getByText("ยกเลิกยอดชุดนี้", { exact: true }).click(); await p.waitForFunction(() => document.querySelector("#sets").textContent.includes("it ยกเลิกเมื่อ"));
      }
      assert.deepEqual(p.errs.filter(e => !/favicon/.test(e)), []);
    }
    const q = await page(1280, 900, "nyflow", c.view); await q.goto(`${c.base}/details?date=${c.day}`); const r = await (await q.request.get(`${c.base}/api/period/data?date=${c.day}`)).json(); assert.equal(r.scan.days[0].pharmacy.med, c.want.med);
    console.log("browser PASS");
  } finally { await b.close(); }
})().catch(e => { console.error(e); process.exit(1); });
