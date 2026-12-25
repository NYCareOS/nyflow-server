// แถบเลือกวันที่หรือเดือนสำหรับหน้า /details และ /journey (รองรับทุกเบราว์เซอร์รวม Safari ด้วยเดือน/พ.ศ. ไทย)
(() => {
  const MONTHS = ["มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน", "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม"];
  const thaiToday = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

  const bar = document.getElementById("periodBar");
  if (!bar) return;

  const today = thaiToday();
  const [curYear, curMonth] = today.split("-").map(Number);
  let kind = "day";
  const listeners = new Set();

  const yearOpts = () => {
    const out = [];
    for (let y = curYear; y >= 2020; y--) out.push(`<option value="${y}">${y + 543} (${y})</option>`);
    return out.join("");
  };

  bar.innerHTML = `<form class="period-form" id="periodForm" novalidate>
    <div class="seg" id="pKindSeg" role="group" aria-label="รูปแบบช่วงเวลา">
      <button type="button" data-kind="day" aria-pressed="true">รายวัน</button>
      <button type="button" data-kind="month" aria-pressed="false">รายเดือน</button>
    </div>
    <label class="p-fld" id="pDayWrap"><span>วันที่</span><input type="date" id="pDate" min="2020-01-01" max="${today}" value="${today}" required></label>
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

  function setKind(next) {
    kind = next === "month" ? "month" : "day";
    bar.querySelectorAll("#pKindSeg button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.kind === kind)));
    dayWrap.hidden = kind !== "day";
    monthWrap.hidden = kind !== "month";
    statusEl.textContent = "";
    statusEl.classList.remove("p-err");
  }

  bar.querySelectorAll("#pKindSeg button").forEach(b => b.addEventListener("click", () => setKind(b.dataset.kind)));

  function currentQuery() {
    if (kind === "month") return `month=${yearSel.value}-${monthSel.value}`;
    const v = (dateIn.value || "").trim();
    return v ? `date=${encodeURIComponent(v)}` : "";
  }

  function trigger() {
    const q = currentQuery();
    if (!q) {
      api.setBusy(false, "เลือกวันที่ก่อน", true);
      return;
    }
    listeners.forEach(fn => { try { fn(q); } catch { /* noop */ } });
  }

  form.addEventListener("submit", e => { e.preventDefault(); trigger(); });

  const api = {
    show() { bar.hidden = false; },
    hide() { bar.hidden = true; },
    kind: () => kind,
    query: currentQuery,
    setBusy(busy, msg = "", isErr = false) {
      goBtn.disabled = Boolean(busy);
      statusEl.textContent = msg;
      statusEl.classList.toggle("p-err", Boolean(isErr));
    },
    onSubmit(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };

  window.nyflowPeriod = api;
})();
