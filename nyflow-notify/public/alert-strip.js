(function () {
  "use strict";

  const SEV = { INFO: "ข้อมูล", WATCH: "เฝ้าดู", WARNING: "เฝ้าระวัง", CRITICAL: "วิกฤต" };
  const STATE = { OPEN: "ยังไม่มีคนรับ", ACKNOWLEDGED: "รับทราบแล้ว", RECOVERY_PENDING: "กำลังกลับสู่ปกติ" };
  const SCOPE = { INFRA: "ระบบ IT", HOSPITAL: "ทั้ง รพ." };

  function clearNode(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  /**
   * Shared Alert Strip widget for NYFlow Insight & NYFlow Journey (PRD FR-06 & Section 12).
   * Reads active incidents from the same Notify backend; never generates alerts on the frontend.
   * Displays a non-blocking warning banner if Notify service is unreachable.
   */
  async function refreshStrip(el, opts) {
    const baseUrl = (opts.baseUrl || "").replace(/\/+$/, "");
    const headers = {};
    if (opts.token) headers["X-Notify-Token"] = opts.token;
    const qs = opts.module ? "?module=" + encodeURIComponent(opts.module) : "";

    clearNode(el);
    const bar = document.createElement("div");
    bar.className = "nyflow-alert-strip";
    bar.setAttribute("role", "status");

    try {
      const res = await fetch(baseUrl + "/api/v1/notify/alert-strip" + qs, { headers });
      if (res.status === 401 || res.status === 403) {
        bar.className = "nyflow-alert-strip strip-neutral";
        bar.textContent = "แถบแจ้งเตือน: เชื่อมต่อด้วย Token ที่มีสิทธิ์เพื่อดูเหตุการณ์ล่าสุด";
        el.appendChild(bar);
        return;
      }
      if (!res.ok) throw new Error("http_" + res.status);
      const data = await res.json();
      const active = Array.isArray(data.active) ? data.active : [];

      if (active.length === 0) {
        bar.className = "nyflow-alert-strip strip-ok";
        bar.textContent = "สถานะแจ้งเตือน: ปกติ ไม่มีเหตุการณ์ค้าง" + (data.trial_count ? ` (โหมดทดลองพบ ${data.trial_count})` : "");
      } else {
        const hasCrit = active.some((a) => a.severity === "CRITICAL");
        bar.className = hasCrit ? "nyflow-alert-strip strip-critical" : "nyflow-alert-strip";
        const summary = active
          .map(
            (a) =>
              `${SEV[a.severity] || a.severity}: ${a.rule_name} (${SCOPE[a.scope] || a.scope}) · ${STATE[a.state] || a.state}${a.data_stale ? " · ข้อมูลล่าช้า" : ""}`,
          )
          .join(" | ");
        bar.textContent = `เหตุการณ์ค้าง ${active.length} รายการ · ${summary}`;
      }
    } catch {
      bar.className = "nyflow-alert-strip strip-critical";
      bar.textContent = "ไม่สามารถติดต่อ NYFlow Notify ได้ — กรุณาใช้ช่องทางประสานงาน IT/คลินิกตามปกติ";
    }
    el.appendChild(bar);
  }

  window.NYFlowAlertStrip = {
    mount(el, opts) {
      if (!el) return { stop() {} };
      const intervalMs = opts.intervalMs || 30000;
      void refreshStrip(el, opts);
      const timer = setInterval(() => void refreshStrip(el, opts), intervalMs);
      return {
        refresh: () => refreshStrip(el, opts),
        stop: () => clearInterval(timer),
      };
    },
  };
})();
