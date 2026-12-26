(function () {
  "use strict";

  const SEV = {
    CRITICAL: ["▲ วิกฤต", "pill-crit", 0],
    WARNING: ["◆ เฝ้าระวัง", "pill-warn", 1],
    WATCH: ["● เฝ้าดู", "pill-ack", 2],
    INFO: ["● ข้อมูล", "pill-ack", 3],
  };
  const STATE = {
    OPEN: ["● ยังไม่มีคนรับ", "pill-open"],
    ACKNOWLEDGED: ["✓ รับทราบแล้ว", "pill-ack"],
    RECOVERY_PENDING: ["↻ กำลังกลับสู่ปกติ", "pill-rec"],
  };
  const SCOPE = {
    IPD: "หอผู้ป่วยใน (IPD)",
    ER: "ห้องฉุกเฉิน (ER)",
    OPD: "ผู้ป่วยนอก (OPD)",
    INFRA: "ระบบ IT",
    HOSPITAL: "ทั้ง รพ.",
  };

  function clearNode(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function make(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function sevRank(s) {
    return SEV[s] ? SEV[s][2] : 9;
  }

  function sortIncidents(list) {
    return list.slice().sort((a, b) => {
      const openDiff = (a.state === "OPEN" ? 0 : 1) - (b.state === "OPEN" ? 0 : 1);
      if (openDiff !== 0) return openDiff;
      const sevDiff = sevRank(a.severity) - sevRank(b.severity);
      if (sevDiff !== 0) return sevDiff;
      const ta = a.opened_at ? Date.parse(a.opened_at) : 0;
      const tb = b.opened_at ? Date.parse(b.opened_at) : 0;
      return ta - tb;
    });
  }

  let seq = 0;

  /**
   * Shared Alert Strip widget for NYFlow Insight, NYFlow Journey & IT Console (PRD FR-06 & Section 12).
   * Compact 1-line summary with expandable list (Option B1). Zero inline styles (CSP style-src 'self').
   */
  async function refreshStrip(el, opts, viewState) {
    const baseUrl = (opts.baseUrl || "").replace(/\/+$/, "");
    const headers = {};
    if (opts.token) headers["X-Notify-Token"] = opts.token;
    const qs = opts.module ? "?module=" + encodeURIComponent(opts.module) : "";

    clearNode(el);
    const bar = make("div", "nyflow-alert-strip");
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
      const active = sortIncidents(Array.isArray(data.active) ? data.active : []);

      if (active.length === 0) {
        bar.className = "nyflow-alert-strip strip-ok";
        bar.textContent =
          "✓ สถานะแจ้งเตือน: ปกติ ไม่มีเหตุการณ์ค้าง" +
          (data.trial_count ? " (โหมดทดลองพบ " + data.trial_count + " รายการ)" : "");
        el.appendChild(bar);
        return;
      }

      const critCount = active.filter((a) => a.severity === "CRITICAL").length;
      const warnCount = active.filter((a) => a.severity === "WARNING").length;
      const otherCount = active.length - critCount - warnCount;
      const openCount = active.filter((a) => a.state === "OPEN").length;
      const top = active[0];

      bar.className = critCount > 0 ? "nyflow-alert-strip strip-critical" : "nyflow-alert-strip";

      const head = make("div", "strip-head");
      const summary = make("div", "strip-summary");
      if (critCount > 0) summary.appendChild(make("span", "pill pill-crit", "▲ วิกฤต " + critCount));
      if (warnCount > 0) summary.appendChild(make("span", "pill pill-warn", "◆ เฝ้าระวัง " + warnCount));
      if (otherCount > 0) summary.appendChild(make("span", "pill pill-ack", "● อื่นๆ " + otherCount));

      const topUnit = SCOPE[top.scope] || top.scope;
      const parts = [];
      if (openCount > 0) parts.push("ยังไม่มีคนรับ " + openCount + " รายการ");
      else parts.push("มีคนรับทราบแล้วทั้งหมด");
      parts.push("สูงสุด: " + topUnit + " · " + top.rule_name);
      summary.appendChild(make("span", "strip-top-text", parts.join(" · ")));
      if (data.trial_count) summary.appendChild(make("span", "pill pill-trial", "◇ ทดลอง " + data.trial_count));

      const listId = "nyflow-strip-list-" + ++seq;
      const list = make("ul", "strip-list");
      list.id = listId;
      list.hidden = !viewState.expanded;

      for (const a of active) {
        const li = make("li");
        li.appendChild(make("span", "pill pill-unit", SCOPE[a.scope] || a.scope));
        const sev = SEV[a.severity] || [a.severity, "pill-ack"];
        li.appendChild(make("span", "pill " + sev[1], sev[0]));
        const st = STATE[a.state] || [a.state, "pill-neutral"];
        li.appendChild(make("span", "pill " + st[1], st[0]));
        if (a.data_stale) li.appendChild(make("span", "pill pill-stale", "◷ ข้อมูลล่าช้า"));
        if (a.delivery_problem) {
          const probText = a.delivery_problem === "privacy_blocked" ? "✕ ส่งไม่ได้: ข้อมูลต้องห้าม" : "✕ ไม่มีปลายทางส่ง";
          li.appendChild(make("span", "pill pill-prob", probText));
        }
        li.appendChild(make("span", "", a.rule_name));
        list.appendChild(li);
      }

      const btn = make(
        "button",
        "strip-toggle",
        viewState.expanded ? "ซ่อนรายการ ▴" : "ดูทั้งหมด (" + active.length + ") ▾",
      );
      btn.type = "button";
      btn.setAttribute("aria-expanded", String(viewState.expanded));
      btn.setAttribute("aria-controls", listId);
      btn.addEventListener("click", () => {
        viewState.expanded = !viewState.expanded;
        list.hidden = !viewState.expanded;
        btn.setAttribute("aria-expanded", String(viewState.expanded));
        btn.textContent = viewState.expanded ? "ซ่อนรายการ ▴" : "ดูทั้งหมด (" + active.length + ") ▾";
      });

      head.appendChild(summary);
      head.appendChild(btn);
      bar.appendChild(head);
      bar.appendChild(list);
    } catch {
      bar.className = "nyflow-alert-strip strip-critical";
      bar.textContent = "✕ ไม่สามารถติดต่อ NYFlow Notify ได้ — กรุณาใช้ช่องทางประสานงาน IT/คลินิกตามปกติ";
    }
    el.appendChild(bar);
  }

  window.NYFlowAlertStrip = {
    mount(el, opts) {
      if (!el) return { refresh() {}, stop() {} };
      const viewState = { expanded: false };
      const intervalMs = opts.intervalMs || 30000;
      void refreshStrip(el, opts, viewState);
      const timer = setInterval(() => void refreshStrip(el, opts, viewState), intervalMs);
      return {
        refresh: () => refreshStrip(el, opts, viewState),
        stop: () => clearInterval(timer),
      };
    },
  };
})();
