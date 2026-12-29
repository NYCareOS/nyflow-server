// แถบเลือกวันที่ สัปดาห์ หรือเดือนสำหรับหน้า /details และ /journey (รองรับทุกเบราว์เซอร์รวม Safari ด้วยเดือน/พ.ศ. ไทย)
(() => {
  const MONTHS = ["มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน", "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม"];
  const thaiToday = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

  const addDays = (s, n) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const mondayOf = s => addDays(s, -((new Date(s + "T00:00:00Z").getUTCDay() + 6) % 7));
  const MO = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  const thaiDay = s => { const [y, m, d] = s.split("-").map(Number); return `${d} ${MO[m - 1]} ${y + 543}`; };
  // สัปดาห์จบเมื่อพ้นจันทร์ 06:00 น. เหมือน server (PUBLISH_HOUR)
  const openMonday = () => mondayOf(new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 10));

  const bar = document.getElementById("periodBar");
  if (!bar) return;

  const today = thaiToday();
  const [curYear, curMonth] = today.split("-").map(Number);
  let kind = "day", monday = addDays(openMonday(), -7), busy = false, waiting = false, stepTimer = null;
  const listeners = new Set();

  const yearOpts = () => {
    const out = [];
    for (let y = curYear; y >= 2020; y--) out.push(`<option value="${y}">${y + 543} (${y})</option>`);
    return out.join("");
  };

  bar.innerHTML = `<form class="period-form" id="periodForm" novalidate>
    <div class="seg" id="pKindSeg" role="group" aria-label="รูปแบบช่วงเวลา">
      <button type="button" data-kind="day" aria-pressed="true">รายวัน</button>
      <button type="button" data-kind="week" aria-pressed="false">รายสัปดาห์</button>
      <button type="button" data-kind="month" aria-pressed="false">รายเดือน</button>
    </div>
    <label class="p-fld" id="pDayWrap"><span>วันที่</span><input type="date" id="pDate" min="2020-01-01" max="${today}" value="${today}" required></label>
    <span class="p-week-wrap" id="pWeekWrap" hidden>
      <label class="p-fld"><span>วันใดก็ได้ในสัปดาห์</span><input type="date" id="pWeekDate" min="2020-01-01" max="${today}" required></label>
      <span class="p-week-nav" role="group" aria-label="เลื่อนสัปดาห์">
        <button type="button" class="p-step" id="pPrev" aria-label="สัปดาห์ก่อน" title="สัปดาห์ก่อน">‹</button>
        <strong id="pWeekRange" aria-live="polite"></strong>
        <button type="button" class="p-step" id="pNext" aria-label="สัปดาห์ถัดไป" title="สัปดาห์ถัดไป">›</button>
      </span>
    </span>
    <span class="p-month-wrap" id="pMonthWrap" hidden>
      <label class="p-fld"><span>เดือน</span><select id="pMonth">${MONTHS.map((m, i) => `<option value="${String(i + 1).padStart(2, "0")}">${m}</option>`).join("")}</select></label>
      <label class="p-fld"><span>ปี พ.ศ.</span><select id="pYear">${yearOpts()}</select></label>
    </span>
    <button type="submit" class="cmp-btn cmp-go" id="pGo">ดูข้อมูล</button>
    <span class="mut p-status" id="pStatus" aria-live="polite"></span>
  </form>`;

  const form = bar.querySelector("#periodForm");
  const dayWrap = bar.querySelector("#pDayWrap");
  const monthWrap = bar.querySelector("#pMonthWrap");
  const dateIn = bar.querySelector("#pDate");
  const monthSel = bar.querySelector("#pMonth");
  const yearSel = bar.querySelector("#pYear");
  const goBtn = bar.querySelector("#pGo");
  const statusEl = bar.querySelector("#pStatus");

  const weekWrap = bar.querySelector("#pWeekWrap");
  const weekIn = bar.querySelector("#pWeekDate");
  const weekRange = bar.querySelector("#pWeekRange");
  const prevBtn = bar.querySelector("#pPrev");
  const nextBtn = bar.querySelector("#pNext");

  monthSel.value = String(curMonth).padStart(2, "0");
  yearSel.value = String(curYear);

  function syncMonthLimit() {
    const y = Number(yearSel.value);
    const maxM = y === curYear ? curMonth : 12;
    Array.from(monthSel.options).forEach(opt => {
      opt.disabled = Number(opt.value) > maxM;
    });
    if (Number(monthSel.value) > maxM) monthSel.value = String(maxM).padStart(2, "0");
  }
  syncMonthLimit();
  yearSel.addEventListener("change", syncMonthLimit);

  function setWeek(day, keepInput = false) {
    const now = thaiToday();
    monday = mondayOf(day);
    if (!keepInput) weekIn.value = monday < "2020-01-01" ? "2020-01-01" : monday;
    weekIn.max = now;
    weekRange.innerHTML = `จ. ${thaiDay(monday)} ถึง อา. ${thaiDay(addDays(monday, 6))}${monday >= openMonday() ? ' <span class="pill warn">ยังไม่ครบสัปดาห์</span>' : ""}`;
    prevBtn.disabled = monday <= "2020-01-01";
    nextBtn.disabled = addDays(monday, 7) > now;
  }
  const weekValid = () => Boolean(weekIn.value) && weekIn.value >= "2020-01-01" && weekIn.value <= thaiToday();
  weekIn.addEventListener("change", () => { if (weekValid()) setWeek(weekIn.value, true); });
  // กดเลื่อนถี่ ๆ ดึงเฉพาะสัปดาห์สุดท้าย และรอรอบที่ดึงอยู่ให้จบก่อน ฐานสำรองจึงไม่ถูกถามซ้อนกัน
  function step(n) {
    setWeek(addDays(monday, n * 7));
    clearTimeout(stepTimer);
    stepTimer = setTimeout(() => { if (kind !== "week") return; if (busy) waiting = true; else trigger(); }, 350);
  }
  prevBtn.addEventListener("click", () => step(-1));
  nextBtn.addEventListener("click", () => step(1));
  setWeek(monday);

  function setKind(next) {
    kind = next === "month" || next === "week" ? next : "day";
    waiting = false;
    bar.querySelectorAll("#pKindSeg button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.kind === kind)));
    dayWrap.hidden = kind !== "day";
    weekWrap.hidden = kind !== "week";
    monthWrap.hidden = kind !== "month";
    statusEl.textContent = "";
    statusEl.classList.remove("p-err");
  }

  bar.querySelectorAll("#pKindSeg button").forEach(b => b.addEventListener("click", () => setKind(b.dataset.kind)));

  function currentQuery() {
    if (kind === "month") return `month=${yearSel.value}-${monthSel.value}`;
    if (kind === "week") return weekValid() ? `week=${mondayOf(weekIn.value) < "2020-01-01" ? "2020-01-01" : mondayOf(weekIn.value)}` : "";
    const v = (dateIn.value || "").trim();
    return v ? `date=${encodeURIComponent(v)}` : "";
  }

  function trigger() {
    const q = currentQuery();
    if (!q) {
      api.setBusy(false, kind === "week" ? "เลือกวันที่ตั้งแต่ปี 2563 ถึงวันนี้" : "เลือกวันที่ก่อน", true);
      return;
    }
    listeners.forEach(fn => { try { fn(q); } catch { /* noop */ } });
  }

  form.addEventListener("submit", e => { e.preventDefault(); clearTimeout(stepTimer); trigger(); });

  const api = {
    show() { bar.hidden = false; },
    hide() { bar.hidden = true; },
    kind: () => kind,
    query: currentQuery,
    setBusy(on, msg = "", isErr = false) {
      busy = Boolean(on);
      goBtn.disabled = busy;
      statusEl.textContent = msg;
      statusEl.classList.toggle("p-err", Boolean(isErr));
      if (!busy && waiting) { waiting = false; setTimeout(() => { if (busy) waiting = true; else trigger(); }); }
    },
    onSubmit(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };

  window.nyflowPeriod = api;
})();
