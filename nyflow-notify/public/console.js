(function () {
  "use strict";

  const TOKEN_KEY = "nyflow_notify_session_token";
  let token = sessionStorage.getItem(TOKEN_KEY) || "";
  let stripHandle = null;

  const $ = (id) => document.getElementById(id);

  function showBanner(msg) {
    const b = $("statusBanner");
    if (!msg) {
      b.classList.add("hidden");
      b.textContent = "";
    } else {
      b.classList.remove("hidden");
      b.textContent = msg;
    }
  }

  function clearEl(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function td(text) {
    const cell = document.createElement("td");
    cell.textContent = text;
    return cell;
  }

  function badge(text, cls) {
    const span = document.createElement("span");
    span.className = "badge " + cls;
    span.textContent = text;
    return span;
  }

  async function apiFetch(path, opts = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
    if (token) headers["X-Notify-Token"] = token;
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "http_" + res.status);
    }
    return data;
  }

  async function loadHealth() {
    try {
      const h = await fetch("/health").then((r) => r.json());
      $("adapterBadge").textContent = "โหมด: " + (h.adapter_mode || "mock").toUpperCase();
      $("healthOutput").textContent = JSON.stringify(h, null, 2);
    } catch {
      $("adapterBadge").textContent = "ออฟไลน์";
      $("healthOutput").textContent = "ไม่สามารถอ่าน /health ได้";
    }
  }

  async function loadAll() {
    await loadHealth();
    if (stripHandle) stripHandle.stop();
    stripHandle = window.NYFlowAlertStrip.mount($("alertStripMount"), { baseUrl: "", token });

    if (!token) {
      showBanner("กรุณาใส่ Notify API Token ด้านบนเพื่อเข้าใช้งานคอนโซล");
      return;
    }
    showBanner("");

    try {
      const [summary, incidents, rules, routes, deliveries] = await Promise.all([
        apiFetch("/api/v1/notify/summary"),
        apiFetch("/api/v1/notify/incidents"),
        apiFetch("/api/v1/notify/rules"),
        apiFetch("/api/v1/notify/routes").catch(() => []),
        apiFetch("/api/v1/notify/deliveries").catch(() => ({ outbox: [], logs: [] })),
      ]);

      $("kpiActive").textContent = String(summary.active_incidents ?? 0);
      $("kpiEnabled").textContent = `${summary.rules_enabled ?? 0} / ${summary.rules_total ?? 0}`;
      $("kpiUnavailable").textContent = String(summary.rules_unavailable ?? 0);
      const pendingCount = (summary.outbox_counts?.PENDING || 0) + (summary.outbox_counts?.RETRY_WAIT || 0);
      $("kpiOutbox").textContent = String(pendingCount);

      renderIncidents(incidents);
      renderRules(rules);
      renderRoutes(routes);
      renderDeliveries(deliveries.outbox || []);
    } catch (err) {
      showBanner("ไม่สามารถโหลดข้อมูลได้: " + err.message);
    }
  }

  function renderIncidents(list) {
    const body = $("incidentsBody");
    clearEl(body);
    if (!list.length) {
      const tr = document.createElement("tr");
      const c = td("ยังไม่มีเหตุการณ์");
      c.colSpan = 7;
      tr.appendChild(c);
      body.appendChild(tr);
      return;
    }
    for (const inc of list) {
      const tr = document.createElement("tr");
      tr.appendChild(td(inc.rule_id));
      tr.appendChild(td(inc.scope));
      const sevCell = document.createElement("td");
      sevCell.appendChild(badge(inc.severity, inc.severity === "CRITICAL" ? "badge-crit" : "badge-warn"));
      tr.appendChild(sevCell);
      tr.appendChild(td(inc.state + (inc.data_stale ? " (STALE)" : "")));
      tr.appendChild(td(inc.opened_at || "-"));
      tr.appendChild(td(inc.acknowledged_at || "-"));

      const act = document.createElement("td");
      const row = document.createElement("div");
      row.className = "btn-row";

      if (inc.state === "OPEN" || inc.state === "ACKNOWLEDGED") {
        const ackBtn = document.createElement("button");
        ackBtn.className = "btn";
        ackBtn.textContent = "รับทราบ (ACK)";
        ackBtn.addEventListener("click", async () => {
          const note = window.prompt("ระบุบันทึกการดำเนินการ (Action Note):");
          if (!note) return;
          try {
            await apiFetch(`/api/v1/notify/incidents/${encodeURIComponent(inc.id)}/ack`, {
              method: "POST",
              body: JSON.stringify({ action_note: note }),
            });
            await loadAll();
          } catch (e) {
            showBanner("ACK ไม่สำเร็จ: " + e.message);
          }
        });
        row.appendChild(ackBtn);

        const resBtn = document.createElement("button");
        resBtn.className = "btn";
        resBtn.textContent = "ปิดด้วยตนเอง";
        resBtn.addEventListener("click", async () => {
          const reason = window.prompt("ระบุเหตุผลการปิดเหตุการณ์ด้วยตนเอง (บังคับ):");
          if (!reason) return;
          try {
            await apiFetch(`/api/v1/notify/incidents/${encodeURIComponent(inc.id)}/resolve`, {
              method: "POST",
              body: JSON.stringify({ reason }),
            });
            await loadAll();
          } catch (e) {
            showBanner("ปิดเหตุการณ์ไม่สำเร็จ: " + e.message);
          }
        });
        row.appendChild(resBtn);
      }
      act.appendChild(row);
      tr.appendChild(act);
      body.appendChild(tr);
    }
  }

  function renderRules(rules) {
    const body = $("rulesBody");
    clearEl(body);
    for (const r of rules) {
      const tr = document.createElement("tr");
      tr.appendChild(td(`${r.id} (rev ${r.revision})`));
      tr.appendChild(td(r.module));
      tr.appendChild(td(r.name));
      tr.appendChild(td(r.threshold !== null ? `${r.comparator} ${r.threshold}` : r.comparator));

      const avail = document.createElement("td");
      avail.appendChild(
        r.data_available
          ? badge("พร้อม", "badge-ok")
          : badge("UNAVAILABLE: " + (r.unavailable_reason || "รอข้อมูล"), "badge-crit"),
      );
      tr.appendChild(avail);

      const mode = document.createElement("td");
      mode.appendChild(
        badge(
          `${r.enabled ? "ENABLED" : "DISABLED"} · ${r.dry_run ? "DRY-RUN" : "LIVE"}`,
          r.enabled ? "badge-info" : "badge-warn",
        ),
      );
      tr.appendChild(mode);

      const act = document.createElement("td");
      const row = document.createElement("div");
      row.className = "btn-row";

      const toggleBtn = document.createElement("button");
      toggleBtn.className = "btn";
      toggleBtn.textContent = r.enabled ? "ปิดกฎ" : "เปิดกฎ";
      toggleBtn.disabled = !r.data_available && !r.enabled;
      toggleBtn.addEventListener("click", async () => {
        try {
          await apiFetch(`/api/v1/notify/rules/${encodeURIComponent(r.id)}`, {
            method: "PATCH",
            body: JSON.stringify({ expected_revision: r.revision, enabled: !r.enabled }),
          });
          await loadAll();
        } catch (e) {
          showBanner("แก้กฎไม่สำเร็จ: " + e.message);
        }
      });
      row.appendChild(toggleBtn);

      if (r.comparator !== "SCHEDULE") {
        const dryBtn = document.createElement("button");
        dryBtn.className = "btn";
        dryBtn.textContent = "ทดสอบ Dry-Run";
        dryBtn.addEventListener("click", async () => {
          const valStr = window.prompt(`กรอกค่าจำลองสำหรับ ${r.metric_key}:`, String((r.threshold ?? 0) + 5));
          if (valStr === null) return;
          const now = new Date().toISOString();
          const winStart = new Date(Date.now() - 300000).toISOString();
          try {
            const out = await apiFetch(`/api/v1/notify/rules/${encodeURIComponent(r.id)}/dry-run`, {
              method: "POST",
              body: JSON.stringify({
                snapshot: {
                  metric_key: r.metric_key,
                  scope: r.scope,
                  window_start: winStart,
                  window_end: now,
                  observed_at: now,
                  value: Number(valStr),
                  unit: r.metric_key.includes("pct") ? "%" : "count",
                  source: r.module === "MONITOR" ? "nyflow-monitor" : "nyflow-insight",
                  coverage: 1,
                  definition_version: "v1",
                },
              }),
            });
            const box = $("dryRunOutput");
            box.classList.remove("hidden");
            box.textContent = `ผล Dry-Run (${r.id}):\n` + JSON.stringify(out, null, 2);
          } catch (e) {
            showBanner("Dry-Run ไม่สำเร็จ: " + e.message);
          }
        });
        row.appendChild(dryBtn);
      }

      act.appendChild(row);
      tr.appendChild(act);
      body.appendChild(tr);
    }
  }

  function renderRoutes(routes) {
    const body = $("routesBody");
    clearEl(body);
    for (const rt of routes) {
      const tr = document.createElement("tr");
      tr.appendChild(td(rt.id));
      tr.appendChild(td(rt.unit));
      tr.appendChild(td(rt.destination_ref));
      tr.appendChild(td(rt.sandbox ? "SANDBOX" : "PRODUCTION"));
      tr.appendChild(td(rt.enabled ? "เปิดใช้งาน" : "ปิด"));

      const act = document.createElement("td");
      const btn = document.createElement("button");
      btn.className = "btn";
      btn.textContent = "ส่งทดสอบ Sandbox";
      btn.disabled = !rt.sandbox || !rt.enabled;
      btn.addEventListener("click", async () => {
        try {
          const out = await apiFetch(`/api/v1/notify/routes/${encodeURIComponent(rt.id)}/test`, {
            method: "POST",
          });
          showBanner(`ทดสอบส่ง Sandbox (${rt.id}) สำเร็จ: ${out.result?.kind}`);
        } catch (e) {
          showBanner("ทดสอบ Sandbox ไม่สำเร็จ: " + e.message);
        }
      });
      act.appendChild(btn);
      tr.appendChild(act);
      body.appendChild(tr);
    }
  }

  function renderDeliveries(outbox) {
    const body = $("deliveriesBody");
    clearEl(body);
    if (!outbox.length) {
      const tr = document.createElement("tr");
      const c = td("ยังไม่มีรายการส่ง");
      c.colSpan = 6;
      tr.appendChild(c);
      body.appendChild(tr);
      return;
    }
    for (const item of outbox) {
      const tr = document.createElement("tr");
      tr.appendChild(td(item.id.slice(0, 8)));
      tr.appendChild(td(item.route_id));
      tr.appendChild(td(item.state));
      tr.appendChild(td(String(item.attempts)));
      tr.appendChild(td((item.payload?.text || "").slice(0, 80)));

      const act = document.createElement("td");
      if (item.state === "DEAD_LETTER" || item.state === "UNKNOWN") {
        const btn = document.createElement("button");
        btn.className = "btn";
        btn.textContent = "ลองส่งใหม่";
        btn.addEventListener("click", async () => {
          try {
            await apiFetch(`/api/v1/notify/deliveries/${encodeURIComponent(item.id)}/retry`, {
              method: "POST",
            });
            await loadAll();
          } catch (e) {
            showBanner("Retry ไม่สำเร็จ: " + e.message);
          }
        });
        act.appendChild(btn);
      }
      tr.appendChild(act);
      body.appendChild(tr);
    }
  }

  // Tab switching
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      const target = btn.getAttribute("data-tab");
      document.querySelectorAll(".panel").forEach((p) => {
        p.classList.toggle("hidden", p.id !== "panel-" + target);
      });
    });
  });

  $("connectBtn").addEventListener("click", () => {
    const val = $("tokenInput").value.trim();
    token = val;
    if (val) sessionStorage.setItem(TOKEN_KEY, val);
    else sessionStorage.removeItem(TOKEN_KEY);
    $("tokenInput").value = "";
    void loadAll();
  });

  $("refreshBtn").addEventListener("click", () => void loadAll());
  void loadAll();
})();
