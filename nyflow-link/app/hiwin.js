// ป้ายสถานะ HiWin ใช้ไฟล์เดียวกันทุกหน้าของ Dashboard และ NYFlow Link (สองสำเนาต้องตรงกัน มีชุดทดสอบคุม)
// <script src="/hiwin.js" data-src="ที่ถามสถานะ" data-page="figures|board|link"></script> และ <span id="hiwin"></span>
(() => {
  const { src, page } = document.currentScript.dataset, box = document.getElementById("hiwin");
  if (!box) return;
  const css = document.createElement("style");
  css.textContent = `#hiwin{display:inline-flex;align-items:center;gap:.5em;padding:.28em .75em;border-radius:1em;border:1px solid #c3d0d8;background:#f3f6f8;color:#3d5262;font-size:max(13px,.85em);font-weight:600;line-height:1.4}
#hiwin:empty{display:none}
#hiwin::before{content:"";flex:none;width:.7em;height:.7em;border-radius:50%;background:#8296a3}
#hiwin.ok{background:#dcfce7;border-color:#9fe0b8;color:#146c3a}#hiwin.ok::before{background:#16a34a}
#hiwin.warn{background:#fef3c7;border-color:#f2c97d;color:#7a4505}#hiwin.warn::before{background:#e59a0b;border-radius:2px}
#hiwin.bad{background:#fee2e2;border-color:#f5b4b0;color:#9f1f17}#hiwin.bad::before{background:#dc2626;border-radius:0;transform:rotate(45deg)}
body.tv #hiwin{font-size:18px}body.tv-board #hiwin{font-size:max(16px,1.3vw)}`;
  document.head.append(css);
  box.setAttribute("role", "status");

  const MONTH = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  // ไม่ใช่ของวันนี้ต้องบอกวันที่ด้วย ไม่อย่างนั้นข้อมูลเมื่อวานจะดูเหมือนเพิ่งมา
  const when = (at, now) => at.slice(0, 10) === now.slice(0, 10) ? at.slice(11) : `${Number(at.slice(8, 10))} ${MONTH[at.slice(5, 7) - 1]} ${at.slice(11)}`;
  function words({ state, at, now, demo }) {
    const t = at && when(at, now), name = demo ? "HiWin จำลอง" : "HiWin", got = page === "link" ? "ตรวจล่าสุด" : "ดึงล่าสุด";
    switch (state) {
      case "ok": return ["ok", `${name} ปกติ · ${got} ${t}`];
      case "partial": return ["warn", `${name} ข้อมูลไม่ครบบางส่วน · ${got} ${t}`];
      case "late": return ["warn", `${name} ข้อมูลอาจล่าช้า · ${t ? "รายการล่าสุด " + t : "ไม่พบรายการล่าสุด"}`];
      case "down": return ["bad", `ต่อ ${name} ไม่ได้ · ${!t ? "ยังไม่เคยต่อได้ตั้งแต่เปิดระบบ" : page === "figures" ? "ตัวเลขที่เห็นเป็นของ " + t : "ต่อได้ล่าสุด " + t}`];
      case "waiting": return ["", `${name} กำลังรอข้อมูลรอบแรก`];
      case "off": return ["", "ไม่ได้ต่อ HiWin (โหมดสาธิต)"];
      default: return ["", "ไม่ทราบสถานะ HiWin"];
    }
  }
  async function look() {
    let out;
    try {
      const r = await fetch(src, { cache: "no-store", signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw 0;
      out = words((await r.json()).hiwin ?? {});
    } catch { out = ["", "ติดต่อเครื่องกลาง NYFlow ไม่ได้ · ไม่ทราบสถานะ HiWin"]; }
    if (box.textContent !== out[1]) [box.className, box.textContent] = out;
    setTimeout(look, 30000);
  }
  look();
})();
