// เมนูซ้ายเขียนแยกในสามหน้า จึงต้องตรวจว่ารายการและลำดับตรงกันทุกหน้า
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const page = f => fs.readFileSync(new URL(`../nyflow-insight/app/public/${f}`, import.meta.url), "utf8");
const menu = f => [...page(f).matchAll(/<a class="sb-btn" href="([^"]+)"[^>]*><span>([^<]+)<\/span>/g)].map(([, href, name]) => [href.startsWith("#") ? "/journey" + href : href, name]);

test("เมนูซ้ายมีรายการเดียวกันทุกหน้า", () => {
  const want = menu("journey.html");
  assert.ok(want.length >= 10 && want.some(([href]) => href === "/journey#cmp"));
  for (const f of ["index.html", "boxes.html"]) assert.deepEqual(menu(f), want, f);
});
