(function () {
  "use strict";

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

    try {
      const res = await fetch(baseUrl + "/api/v1/notify/alert-strip" + qs, { headers });
      if (res.status === 401 || res.status === 403) {
        bar.textContent = "แถบแจ้งเตือน: กรุณาเชื่อมต่อด้วย Token ที่มีสิทธิ์เพื่อดูเหตุการณ์ล่าสุด";
        el.appendChild(bar);
        return;
      }
      if (!res.ok) throw new Error("http_" + res.status);
      const data = await res.json();
      const active = Array.isArray(data.active) ? data.active : [];

      if (active.length === 0) {
        bar.className = "nyflow-alert-strip strip-ok";
        bar.textContent = "สถานะแจ้งเตือน: ปกติ (ไม่มีเหตุการณ์ค้างดำเนินการ)";
      } else {
        const hasCrit = active.some((a) => a.severity === "CRITICAL");
        bar.className = hasCrit ? "nyflow-alert-strip strip-critical" : "nyflow-alert-strip";
        const summary = active
          .map((a) => `[${a.severity}] ${a.rule_name} (${a.scope}) — ${a.state}${a.data_stale ? " [STALE]" : ""}`)
          .join(" | ");
        bar.textContent = `แจ้งเตือนค้างดำเนินการ (${active.length}): ${summary}`;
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
