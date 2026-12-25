(function () {
  "use strict";

  const TOKEN_KEY = "nyflow_notify_session_token";
  const REFRESH_MS = 30000;
  const ACTIVE_STATES = new Set(["OPEN", "ACKNOWLEDGED", "RECOVERY_PENDING"]);
  const IT_TABS = ["overview", "incidents", "rules", "routes", "deliveries", "health"];

  let token = sessionStorage.getItem(TOKEN_KEY) || "";
  let stripHandle = null;
  let refreshTimer = null;
  let state = { incidents: [], rules: [], routes: [], outbox: [], health: null, sending: { paused: false } };

  const $ = (id) => document.getElementById(id);

  // ---------- Thai labels ----------
  const LABELS = {
    state: {
      NORMAL: "ปกติ",
      PENDING: "รอยืนยัน",
      OPEN: "ยังไม่มีคนรับ",
      ACKNOWLEDGED: "รับทราบแล้ว",
      RECOVERY_PENDING: "กำลังกลับสู่ปกติ",
      RESOLVED: "ปิดแล้ว",
    },
    severity: { INFO: "ข้อมูล", WATCH: "เฝ้าดู", WARNING: "เฝ้าระวัง", CRITICAL: "วิกฤต" },
    scope: { INFRA: "ระบบ IT", HOSPITAL: "ทั้งโรงพยาบาล", OPD: "OPD", ER: "ER", IPD: "IPD" },
    module: { INSIGHT: "ภาพรวม รพ.", JOURNEY: "เส้นทางผู้ป่วย", MONITOR: "เฝ้าระบบ" },
    comparator: { GT: ">", GTE: "≥", LT: "<", LTE: "≤", EQ: "=" },
    outbox: {
      PENDING: "รอส่ง",
      PROCESSING: "กำลังส่ง",
      ACCEPTED_BY_PROVIDER: "ส่งสำเร็จ",
      SIMULATED: "จำลอง (ไม่ได้ส่งจริง)",
      RETRY_WAIT: "รอส่งซ้ำ",
      UNKNOWN: "ไม่ทราบผล",
      DEAD_LETTER: "ส่งไม่สำเร็จ",
      CANCELLED: "ยกเลิก",
    },
    hold: {
      sending_paused: "พักไว้: หยุดส่งทั้งหมดอยู่",
      channel_disabled: "พักไว้: ช่องทางส่งปิดอยู่",
      route_disabled: "พักไว้: ปลายทางปิดอยู่",
      rule_disabled: "พักไว้: กฎปิดอยู่",
      rule_dry_run: "พักไว้: กฎอยู่โหมดทดลอง",
    },
    deliveryProblem: {
      no_route: "ไม่มีปลายทางส่ง",
      privacy_blocked: "ไม่ได้ส่ง: ข้อความมีข้อมูลต้องห้าม",
    },
    unit: { sec: "วินาที", min: "นาที", count: "ราย", "%": "%" },
  };
  const label = (group, key) => (LABELS[group] && LABELS[group][key]) || key || "-";

  const ERROR_TEXT = {
    unauthorized: "Token ไม่ถูกต้องหรือหมดอายุ กดเปลี่ยน Token แล้วใส่ใหม่",
    forbidden: "Token นี้ไม่มีสิทธิ์ทำรายการนี้",
    rule_revision_conflict: "มีคนแก้กฎนี้ไปก่อนแล้ว ระบบโหลดข้อมูลใหม่ให้ ลองอีกครั้ง",
    cannot_enable_rule_with_unavailable_data: "ยังเปิดกฎนี้ไม่ได้ เพราะยังไม่มีข้อมูลให้ตรวจ",
    route_disabled: "ปลายทางนี้ถูกปิดอยู่",
    route_test_requires_sandbox_route: "ทดสอบได้เฉพาะปลายทางทดสอบเท่านั้น",
    provider_adapter_not_configured: "ยังไม่ได้ตั้งค่าตัวส่งข้อความ",
    channel_disabled: "ช่องทางส่งนี้ถูกปิดอยู่",
    sending_paused: "ตอนนี้หยุดส่งทั้งหมดอยู่ เปิดส่งก่อนแล้วลองใหม่",
    incident_already_resolved: "เหตุการณ์นี้ปิดไปแล้ว",
    recovery_threshold_inverted: "ค่ากลับปกติอยู่ผิดด้านของเกณฑ์แจ้งเตือน",
    threshold_required: "กฎนี้ต้องมีเกณฑ์แจ้งเตือน",
    delivery_changed_meanwhile: "รายการนี้เปลี่ยนไปแล้ว ระบบโหลดข้อมูลใหม่ให้",
    resolution_reason_required: "ต้องระบุเหตุผลการปิด",
    invalid_ack_payload: "ข้อมูลรับทราบไม่ครบ",
    network: "ติดต่อ NYFlow Notify ไม่ได้ ตรวจเครือข่ายหรือแจ้ง IT",
  };
  function errorText(err) {
    const code = (err && err.message) || "";
    if (ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (code === "http_401") return ERROR_TEXT.unauthorized;
    if (code === "http_403" || /forbidden|not_allowed|role/i.test(code)) return ERROR_TEXT.forbidden;
    if (/state|transition/i.test(code)) return "สถานะเหตุการณ์เปลี่ยนไปแล้ว ระบบโหลดข้อมูลใหม่ให้";
    return "ทำรายการไม่สำเร็จ (" + code + ") ลองใหม่ หรือแจ้ง IT";
  }

  // ---------- time ----------
  const fmtDateTime = new Intl.DateTimeFormat("th-TH", {
    timeZone: "Asia/Bangkok",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const fmtTime = new Intl.DateTimeFormat("th-TH", {
    timeZone: "Asia/Bangkok",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  function thaiTime(iso) {
    if (!iso) return "-";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "-" : fmtDateTime.format(d) + " น.";
  }
  function ago(iso) {
    if (!iso) return "";
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
    if (mins < 1) return "เมื่อสักครู่";
    if (mins < 60) return mins + " นาทีที่แล้ว";
    const h = Math.floor(mins / 60);
    if (h < 24) return h + " ชม. " + (mins % 60) + " นาทีที่แล้ว";
    return Math.floor(h / 24) + " วันที่แล้ว";
  }

  // ---------- DOM helpers ----------
  function el(tag, opts, children) {
    const node = document.createElement(tag);
    if (opts) {
      if (opts.cls) node.className = opts.cls;
      if (opts.text !== undefined) node.textContent = opts.text;
      if (opts.title) node.title = opts.title;
      if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, v);
    }
    for (const c of children || []) if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    return node;
  }
  const clearEl = (node) => { while (node.firstChild) node.removeChild(node.firstChild); };
  const td = (content) => el("td", null, [typeof content === "string" ? content : content]);
  const badge = (text, cls) => el("span", { cls: "badge " + cls, text });

  function severityBadge(sev) {
    const cls = sev === "CRITICAL" ? "badge-crit" : sev === "WARNING" ? "badge-warn" : "badge-info";
    return badge(label("severity", sev), cls);
  }
  function stateBadge(s) {
    const cls = s === "OPEN" ? "badge-warn" : s === "RESOLVED" ? "badge-neutral" : "badge-info";
    return badge(label("state", s), cls);
  }

  function problemBadge(inc) {
    return inc.delivery_problem ? badge(label("deliveryProblem", inc.delivery_problem), "badge-crit") : null;
  }

  function showBanner(msg) {
    const b = $("statusBanner");
    b.textContent = msg || "";
    b.classList.toggle("hidden", !msg);
    if (msg) $("toast").classList.add("hidden");
  }
  let toastTimer = null;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 6000);
  }

  // ---------- API ----------
  async function apiFetch(path, opts = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
    if (token) headers["X-Notify-Token"] = token;
    let res;
    try {
      res = await fetch(path, Object.assign({}, opts, { headers }));
    } catch {
      throw new Error("network");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "http_" + res.status);
    return data;
  }

  // ---------- confirm dialog (replaces window.prompt) ----------
  /**
   * opts: { title, context: [[label, value]], warning, noteLabel, noteRequired, confirmLabel, danger }
   * resolves to { note } on confirm, or null on cancel.
   */
  function askAction(opts) {
    const dlg = $("actionDialog");
    const note = $("dialogNote");
    const noteErr = $("dialogNoteError");
    const confirmBtn = $("dialogConfirm");
    const opener = document.activeElement;

    $("dialogTitle").textContent = opts.title;
    const ctx = $("dialogContext");
    clearEl(ctx);
    for (const [k, v] of opts.context || []) {
      ctx.appendChild(el("dt", { text: k }));
      ctx.appendChild(el("dd", { text: v }));
    }
    const warn = $("dialogWarning");
    warn.textContent = opts.warning || "";
    warn.classList.toggle("hidden", !opts.warning);
    $("dialogNoteWrap").classList.toggle("hidden", !opts.noteLabel);
    $("dialogNoteLabel").textContent = opts.noteLabel || "";
    note.value = "";
    noteErr.classList.add("hidden");
    note.removeAttribute("aria-invalid");
    confirmBtn.textContent = opts.confirmLabel;
    confirmBtn.className = "btn " + (opts.danger ? "btn-danger" : "btn-primary");

    return new Promise((resolve) => {
      function cleanup(result) {
        confirmBtn.removeEventListener("click", onConfirm);
        $("dialogCancel").removeEventListener("click", onCancel);
        dlg.removeEventListener("cancel", onCancel);
        if (dlg.open) dlg.close();
        if (opener && opener.focus && document.contains(opener)) opener.focus();
        resolve(result);
      }
      function onConfirm() {
        const v = note.value.trim();
        if (opts.noteLabel && opts.noteRequired && !v) {
          noteErr.classList.remove("hidden");
          note.setAttribute("aria-invalid", "true");
          note.focus();
          return;
        }
        cleanup({ note: v });
      }
      function onCancel(e) {
        if (e) e.preventDefault();
        cleanup(null);
      }
      confirmBtn.addEventListener("click", onConfirm);
      $("dialogCancel").addEventListener("click", onCancel);
      dlg.addEventListener("cancel", onCancel);
      dlg.showModal();
      (opts.noteLabel ? note : $("dialogCancel")).focus();
    });
  }

  // ---------- data shaping ----------
  const ruleById = (id) => state.rules.find((r) => r.id === id);

  // ข้อความเดียวกับ src/bedText.ts: เลขที่ปัดแล้วห้ามอ่านเหมือนเตียงเต็มสนิท
  function bedsLeftText(used, open, rounded) {
    const free = open - used;
    if (!rounded) return free <= 0 ? `เต็ม ${open} เตียง (ใช้ ${used})` : `ว่าง ${free} จาก ${open} เตียง (ใช้ ${used})`;
    const most = free + 2;
    if (most <= 0) return `เต็ม ${open} เตียง`;
    return most <= 4 ? `ว่างไม่เกิน ${most} จาก ${open} เตียง อาจเต็มแล้ว` : `ว่างราว ${free} จาก ${open} เตียง (ใช้ราว ${used})`;
  }

  function currentValueText(rule, scope) {
    const snaps = (state.health && state.health.scheduler && state.health.scheduler.latestSnapshots) || {};
    const snap = rule ? snaps[rule.metric_key + ":" + scope] : null;
    if (!snap) return null;
    if (snap.value === null || snap.value === undefined) return "ไม่มีข้อมูล";
    if (rule.metric_key === "device_heartbeat_age_sec" && snap.value >= 999) return "ติดต่อเครื่องไม่ได้";
    if (rule.metric_key === "bed_occupancy_pct" && snap.denominator) return bedsLeftText(Math.round((snap.value * snap.denominator) / 100), snap.denominator, snap.approx === true);
    return snap.value + " " + label("unit", snap.unit);
  }
  function thresholdText(rule) {
    if (!rule) return "-";
    if (rule.comparator === "SCHEDULE") return "ตามเวลาที่ตั้งไว้";
    if (rule.threshold === null) return label("comparator", rule.comparator);
    const unit = /_sec$/.test(rule.metric_key) ? " วินาที" : /pct/.test(rule.metric_key) ? "%" : "";
    return label("comparator", rule.comparator) + " " + rule.threshold + unit;
  }
  function ruleTitle(rule, fallbackId) {
    return rule ? rule.name : fallbackId;
  }

  // ---------- incident actions ----------
  function incidentContext(inc) {
    const rule = ruleById(inc.rule_id);
    const ctx = [
      ["เรื่อง", ruleTitle(rule, inc.rule_id)],
      ["หน่วย", label("scope", inc.scope)],
      ["ระดับ", label("severity", inc.severity)],
      ["เปิดเมื่อ", thaiTime(inc.opened_at) + " (" + ago(inc.opened_at) + ")"],
    ];
    const v = currentValueText(rule, inc.scope);
    if (v) ctx.push(["ค่าล่าสุด", v + " · เกณฑ์ " + thresholdText(rule)]);
    return ctx;
  }

  async function ackIncident(inc) {
    const ans = await askAction({
      title: "รับทราบเหตุการณ์",
      context: incidentContext(inc),
      noteLabel: "กำลังทำอะไร (เช่น โทรแจ้ง IT แล้ว)",
      noteRequired: true,
      confirmLabel: "รับทราบ",
    });
    if (!ans) return;
    try {
      await apiFetch(`/api/v1/notify/incidents/${encodeURIComponent(inc.id)}/ack`, {
        method: "POST",
        body: JSON.stringify({ action_note: ans.note }),
      });
      toast("รับทราบแล้ว: " + ruleTitle(ruleById(inc.rule_id), inc.rule_id) + " · ระบบยังเฝ้าต่อจนค่ากลับปกติ");
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("รับทราบไม่สำเร็จ: " + errorText(e));
    }
  }

  async function resolveIncident(inc) {
    const ans = await askAction({
      title: "ปิดเหตุการณ์ด้วยตนเอง",
      context: incidentContext(inc),
      warning: "ใช้เมื่อแก้ปัญหาแล้วหรือเป็นการแจ้งผิดเท่านั้น ถ้าค่ายังเกินเกณฑ์ ระบบจะเปิดเหตุการณ์ใหม่ในรอบตรวจถัดไป",
      noteLabel: "เหตุผลที่ปิด (บันทึกในประวัติ)",
      noteRequired: true,
      confirmLabel: "ปิดเหตุการณ์",
      danger: true,
    });
    if (!ans) return;
    try {
      await apiFetch(`/api/v1/notify/incidents/${encodeURIComponent(inc.id)}/resolve`, {
        method: "POST",
        body: JSON.stringify({ reason: ans.note }),
      });
      toast("ปิดเหตุการณ์แล้ว: " + ruleTitle(ruleById(inc.rule_id), inc.rule_id));
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("ปิดเหตุการณ์ไม่สำเร็จ: " + errorText(e));
    }
  }

  function incidentButtons(inc) {
    const row = el("div", { cls: "btn-row" });
    if (inc.state === "OPEN") {
      const b = el("button", { cls: "btn btn-primary", text: "รับทราบ", attrs: { type: "button" } });
      b.addEventListener("click", () => void ackIncident(inc));
      row.appendChild(b);
    }
    if (ACTIVE_STATES.has(inc.state)) {
      const b = el("button", { cls: "btn btn-ghost", text: "ปิดด้วยตนเอง", attrs: { type: "button" } });
      b.addEventListener("click", () => void resolveIncident(inc));
      row.appendChild(b);
    }
    return row;
  }

  // ---------- unit view (cards) ----------
  function renderUnitCards() {
    const box = $("unitCards");
    clearEl(box);
    const open = state.incidents.filter((i) => ACTIVE_STATES.has(i.state));
    const active = open.filter((i) => !i.trial);
    const trials = open.length - active.length;
    if (trials) box.appendChild(el("p", { cls: "muted small", text: `โหมดทดลองพบ ${trials} เหตุการณ์ ยังไม่ส่ง LINE ดูได้ที่หน้า IT` }));
    if (!active.length) {
      box.appendChild(
        el("div", { cls: "card empty-state" }, [
          el("strong", { text: "ไม่มีเหตุการณ์ค้าง" }),
          el("p", { cls: "muted", text: "ทุกกฎที่เปิดใช้อยู่ในเกณฑ์ปกติ" }),
        ]),
      );
      return;
    }
    active.sort((a, b) => (a.state === "OPEN" ? -1 : 0) - (b.state === "OPEN" ? -1 : 0));
    for (const inc of active) {
      const rule = ruleById(inc.rule_id);
      const sevCls = inc.severity === "CRITICAL" ? "sev-crit" : inc.severity === "WARNING" ? "sev-warn" : "sev-info";
      const meta = [
        el("span", { text: label("scope", inc.scope) }),
        el("span", { text: "เปิด " + thaiTime(inc.opened_at) + " · " + ago(inc.opened_at) }),
      ];
      const v = currentValueText(rule, inc.scope);
      const lines = [
        el("div", { cls: "incident-top" }, [severityBadge(inc.severity), stateBadge(inc.state), inc.data_stale ? badge("ข้อมูลล่าช้า", "badge-neutral") : null, problemBadge(inc)]),
        el("h3", { text: ruleTitle(rule, inc.rule_id) }),
        el("div", { cls: "incident-meta muted" }, meta),
        v ? el("div", { cls: "incident-value", text: "ค่าล่าสุด: " + v + " · เกณฑ์ " + thresholdText(rule) }) : null,
        inc.acknowledged_at ? el("div", { cls: "incident-ack", text: "รับทราบเมื่อ " + thaiTime(inc.acknowledged_at) }) : null,
        incidentButtons(inc),
      ];
      box.appendChild(el("article", { cls: "card incident-card " + sevCls, attrs: { id: "incident-" + inc.id } }, lines));
    }
  }

  // ---------- IT view ----------
  function renderIncidentsTable() {
    const body = $("incidentsBody");
    clearEl(body);
    const f = $("incidentFilter").value;
    const list = state.incidents.filter((i) =>
      f === "all" ? true : f === "active" ? ACTIVE_STATES.has(i.state) : i.state === f,
    );
    if (!list.length) {
      const c = td("ไม่มีเหตุการณ์ในตัวกรองนี้");
      c.colSpan = 7;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const inc of list) {
      const rule = ruleById(inc.rule_id);
      body.appendChild(
        el("tr", null, [
          td(el("span", { text: ruleTitle(rule, inc.rule_id), title: inc.rule_id })),
          td(label("scope", inc.scope)),
          td(severityBadge(inc.severity)),
          td(el("span", null, [stateBadge(inc.state), inc.trial ? badge("ทดลอง", "badge-neutral") : null, inc.data_stale ? " ข้อมูลล่าช้า" : "", problemBadge(inc)])),
          td(el("span", { text: thaiTime(inc.opened_at), title: ago(inc.opened_at) })),
          td(thaiTime(inc.acknowledged_at)),
          td(incidentButtons(inc)),
        ]),
      );
    }
  }

  async function toggleRule(r) {
    if (r.enabled) {
      const ans = await askAction({
        title: "ปิดกฎ " + r.name,
        context: [
          ["กฎ", r.name + " (" + r.id + ")"],
          ["หน่วย", label("scope", r.scope)],
          ["ตอนนี้", r.dry_run ? "เปิด · ทดลอง (ไม่ส่งจริง)" : "เปิด · ส่งจริง"],
        ],
        warning: "เมื่อปิดแล้ว ระบบจะหยุดตรวจกฎนี้ ถ้าเกิดปัญหาจะไม่มีข้อความแจ้งเตือนเลย จนกว่าจะเปิดกลับ",
        noteLabel: "เหตุผลที่ปิด (บันทึกในประวัติ)",
        noteRequired: true,
        confirmLabel: "ปิดกฎนี้",
        danger: true,
      });
      if (!ans) return;
      await patchRule(r, { enabled: false, change_reason: ans.note }, "ปิดกฎแล้ว: " + r.name);
    } else {
      const ans = await askAction({
        title: "เปิดกฎ " + r.name,
        context: [
          ["กฎ", r.name + " (" + r.id + ")"],
          ["เกณฑ์", thresholdText(r)],
          ["โหมดหลังเปิด", r.dry_run ? "ทดลอง (ไม่ส่งจริง)" : "ส่งจริง"],
        ],
        warning: r.dry_run ? "" : "กฎนี้ตั้งเป็นส่งจริง เมื่อเกินเกณฑ์จะส่งข้อความไปยังปลายทางที่อนุมัติทันที",
        noteLabel: "หมายเหตุ (ไม่บังคับ)",
        noteRequired: false,
        confirmLabel: "เปิดกฎ",
      });
      if (!ans) return;
      const patch = { enabled: true };
      if (ans.note) patch.change_reason = ans.note;
      await patchRule(r, patch, "เปิดกฎแล้ว: " + r.name);
    }
  }

  async function patchRule(r, patch, okMsg) {
    try {
      await apiFetch(`/api/v1/notify/rules/${encodeURIComponent(r.id)}`, {
        method: "PATCH",
        body: JSON.stringify(Object.assign({ expected_revision: r.revision }, patch)),
      });
      toast(okMsg);
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("แก้กฎไม่สำเร็จ: " + errorText(e));
    }
  }

  async function dryRunRule(r) {
    const suggested = String((r.threshold ?? 0) + 5);
    const ans = await askAction({
      title: "ทดลองกฎ " + r.name,
      context: [["เกณฑ์", thresholdText(r)], ["ผลกระทบ", "ไม่ส่งข้อความ ไม่สร้างเหตุการณ์จริง"]],
      noteLabel: "ค่าที่ต้องการลอง (ตัวเลข เช่น " + suggested + ")",
      noteRequired: true,
      confirmLabel: "ทดลอง",
    });
    if (!ans) return;
    const value = Number(ans.note);
    if (!Number.isFinite(value)) {
      showBanner("ค่าที่ลองต้องเป็นตัวเลข");
      return;
    }
    const now = new Date().toISOString();
    try {
      const out = await apiFetch(`/api/v1/notify/rules/${encodeURIComponent(r.id)}/dry-run`, {
        method: "POST",
        body: JSON.stringify({
          snapshot: {
            metric_key: r.metric_key,
            scope: r.scope,
            window_start: new Date(Date.now() - 300000).toISOString(),
            window_end: now,
            observed_at: now,
            value,
            unit: r.metric_key.includes("pct") ? "%" : /_sec$/.test(r.metric_key) ? "sec" : "count",
            source: r.module === "MONITOR" ? "nyflow-monitor" : "nyflow-insight",
            coverage: 1,
            definition_version: "v1",
          },
        }),
      });
      const box = $("dryRunOutput");
      clearEl(box);
      box.appendChild(el("h3", { text: "ผลทดลอง: " + r.name + " ที่ค่า " + value }));
      box.appendChild(el("pre", { cls: "code-box", text: JSON.stringify(out, null, 2) }));
      box.classList.remove("hidden");
      box.scrollIntoView({ block: "nearest" });
    } catch (e) {
      showBanner("ทดลองไม่สำเร็จ: " + errorText(e));
    }
  }

  function renderRules() {
    const body = $("rulesBody");
    clearEl(body);
    if (!state.rules.length) {
      const c = td("ยังไม่มีกฎ");
      c.colSpan = 6;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const r of state.rules) {
      const nameCell = el("div", null, [
        el("strong", { text: r.name }),
        el("div", { cls: "muted small", text: r.id + " · รุ่นที่ " + r.revision }),
      ]);
      const avail = r.data_available
        ? badge("พร้อม", "badge-ok")
        : el("span", { cls: "badge badge-neutral", text: "ยังไม่มีข้อมูล", title: r.unavailable_reason || "" });
      const status = !r.enabled
        ? badge("ปิดอยู่", "badge-neutral")
        : r.dry_run
          ? badge("เปิด · ทดลอง (ไม่ส่งจริง)", "badge-info")
          : badge("เปิด · ส่งจริง", "badge-live");

      const row = el("div", { cls: "btn-row" });
      const toggle = el("button", {
        cls: "btn " + (r.enabled ? "btn-danger-outline" : ""),
        text: r.enabled ? "ปิดกฎ…" : "เปิดกฎ…",
        attrs: { type: "button" },
      });
      if (!r.data_available && !r.enabled) {
        toggle.disabled = true;
        toggle.title = "เปิดไม่ได้: ยังไม่มีข้อมูลให้ตรวจ";
        toggle.setAttribute("aria-description", "เปิดไม่ได้เพราะยังไม่มีข้อมูลให้ตรวจ");
      }
      toggle.addEventListener("click", () => void toggleRule(r));
      if (r.comparator !== "SCHEDULE" && r.data_available) {
        const dry = el("button", { cls: "btn btn-ghost", text: "ทดลองค่า…", attrs: { type: "button" } });
        dry.addEventListener("click", () => void dryRunRule(r));
        row.appendChild(dry);
      }
      row.appendChild(toggle);

      body.appendChild(
        el("tr", null, [
          td(nameCell),
          td(label("module", r.module) + " · " + label("scope", r.scope)),
          td(thresholdText(r)),
          td(avail),
          td(status),
          td(row),
        ]),
      );
    }
  }

  async function testRoute(rt) {
    const ans = await askAction({
      title: "ส่งข้อความทดสอบ",
      context: [
        ["ปลายทาง", rt.destination_ref],
        ["ข้อความ", "[NYFlow Monitor | SANDBOX TEST] ทดสอบการส่งข้อความ (ไม่มีข้อมูลผู้ป่วย)"],
      ],
      warning: "ข้อความจะเข้ากลุ่มทดสอบจริง 1 ข้อความ ถ้าตัวส่งอยู่โหมดจริง",
      confirmLabel: "ส่งทดสอบ",
    });
    if (!ans) return;
    try {
      const out = await apiFetch(`/api/v1/notify/routes/${encodeURIComponent(rt.id)}/test`, { method: "POST" });
      const kind = out && out.result && out.result.kind;
      await loadAll();
      if (kind === "accepted") toast("ส่งทดสอบสำเร็จ: " + rt.destination_ref);
      else if (kind === "simulated") toast("ทดสอบแบบจำลอง: ไม่มีข้อความเข้า LINE จริง");
      else showBanner("ส่งทดสอบไม่สำเร็จ (" + (kind || "ไม่ทราบผล") + ") ดูประวัติการส่ง");
    } catch (e) {
      await loadAll();
      showBanner("ส่งทดสอบไม่สำเร็จ: " + errorText(e));
    }
  }

  function renderRoutes() {
    const body = $("routesBody");
    clearEl(body);
    if (!state.routes.length) {
      const c = td("ยังไม่มีปลายทาง");
      c.colSpan = 6;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const rt of state.routes) {
      const btn = el("button", { cls: "btn btn-ghost", text: "ส่งทดสอบ…", attrs: { type: "button" } });
      if (!rt.sandbox || !rt.enabled) {
        btn.disabled = true;
        btn.title = !rt.sandbox ? "ทดสอบได้เฉพาะปลายทางทดสอบ" : "ปลายทางนี้ปิดอยู่";
      }
      btn.addEventListener("click", () => void testRoute(rt));
      body.appendChild(
        el("tr", null, [
          td(el("div", null, [el("strong", { text: rt.destination_ref }), el("div", { cls: "muted small", text: rt.id })])),
          td(label("scope", rt.unit)),
          td((rt.severity_filter || []).map((s) => label("severity", s)).join(", ") || "-"),
          td(rt.sandbox ? badge("ทดสอบ", "badge-info") : badge("ใช้งานจริง", "badge-live")),
          td(rt.enabled ? "เปิด" : "ปิด"),
          td(btn),
        ]),
      );
    }
  }

  async function retryDelivery(item) {
    const ans = await askAction({
      title: "ส่งข้อความนี้ซ้ำ",
      context: [
        ["ปลายทาง", item.route_id],
        ["สถานะเดิม", label("outbox", item.state)],
        ["ข้อความ", (item.payload && item.payload.text) || "-"],
      ],
      confirmLabel: "ส่งซ้ำ",
    });
    if (!ans) return;
    try {
      await apiFetch(`/api/v1/notify/deliveries/${encodeURIComponent(item.id)}/retry`, { method: "POST" });
      toast("เข้าคิวส่งซ้ำแล้ว");
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("ส่งซ้ำไม่สำเร็จ: " + errorText(e));
    }
  }

  async function reconcileDelivery(item, delivered) {
    const ans = await askAction({
      title: delivered ? "ยืนยันว่าข้อความถึงแล้ว" : "ยืนยันว่าข้อความไม่ถึง แล้วส่งใหม่",
      context: [
        ["ปลายทาง", item.route_id],
        ["ข้อความ", (item.payload && item.payload.text) || "-"],
      ],
      warning: delivered ? "" : "เปิดกลุ่ม LINE ดูก่อน ถ้าข้อความเคยถึงแล้ว การส่งใหม่จะทำให้ได้รับสองครั้ง",
      noteLabel: "ตรวจจากที่ไหน (บันทึกในประวัติ)",
      noteRequired: true,
      confirmLabel: delivered ? "ถึงแล้ว" : "ไม่ถึง ส่งใหม่",
      danger: !delivered,
    });
    if (!ans) return;
    try {
      await apiFetch(`/api/v1/notify/deliveries/${encodeURIComponent(item.id)}/reconcile`, {
        method: "POST",
        body: JSON.stringify({ delivered, reason: ans.note }),
      });
      toast(delivered ? "บันทึกว่าถึงแล้ว" : "เข้าคิวส่งใหม่แล้ว");
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("บันทึกผลไม่สำเร็จ: " + errorText(e));
    }
  }

  async function toggleSending() {
    const pause = !state.sending.paused;
    const held = state.outbox.filter((o) => o.state === "PENDING" || o.state === "RETRY_WAIT").length;
    const ans = await askAction({
      title: pause ? "หยุดส่งข้อความทั้งหมด" : "เปิดส่งข้อความอีกครั้ง",
      context: [["ข้อความรอส่ง", held + " รายการ"]],
      warning: pause
        ? "จะไม่มีข้อความแจ้งเตือนออกไปเลยจนกว่าจะเปิดส่งอีกครั้ง ระบบยังตรวจและแสดงเหตุการณ์ในหน้านี้ตามเดิม"
        : "ข้อความที่พักไว้จะถูกส่งออกไปทันที แม้เหตุการณ์จะผ่านไปแล้ว",
      noteLabel: "เหตุผล (บันทึกในประวัติ)",
      noteRequired: true,
      confirmLabel: pause ? "หยุดส่ง" : "เปิดส่ง",
      danger: pause,
    });
    if (!ans) return;
    try {
      await apiFetch("/api/v1/notify/sending", {
        method: "POST",
        body: JSON.stringify({ paused: pause, reason: ans.note }),
      });
      toast(pause ? "หยุดส่งทั้งหมดแล้ว" : "เปิดส่งแล้ว");
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("เปลี่ยนสถานะการส่งไม่สำเร็จ: " + errorText(e));
    }
  }

  function renderSending() {
    const s = state.sending;
    const btn = $("sendingBtn");
    btn.textContent = s.paused ? "เปิดส่งอีกครั้ง…" : "หยุดส่งทั้งหมด…";
    btn.className = "btn " + (s.paused ? "btn-primary" : "btn-danger-outline");
    const note = $("sendingNote");
    note.classList.toggle("hidden", !s.paused);
    note.textContent = s.paused
      ? "หยุดส่งทั้งหมดอยู่ ตั้งแต่ " + thaiTime(s.changed_at) + " โดย " + (s.changed_by || "-") + " · เหตุผล: " + (s.reason || "-")
      : "";
  }

  function renderDeliveries() {
    renderSending();
    const body = $("deliveriesBody");
    clearEl(body);
    const isTrial = (i) => i.state === "SIMULATED";
    const f = $("deliveryFilter").value;
    const list = state.outbox.filter((i) => (f === "all" ? true : f === "trial" ? isTrial(i) : !isTrial(i)));
    $("deliveryCount").textContent = `ส่งจริง ${state.outbox.filter((i) => !isTrial(i)).length} · ทดลอง ${state.outbox.filter(isTrial).length} (จากรายการล่าสุดที่โหลดมา)`;
    if (!list.length) {
      const c = td(state.outbox.length ? "ไม่มีรายการในตัวกรองนี้" : "ยังไม่มีรายการส่ง");
      c.colSpan = 6;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const item of list) {
      const st = item.state;
      const cls = st === "ACCEPTED_BY_PROVIDER" ? "badge-ok" : st === "DEAD_LETTER" ? "badge-crit" : st === "UNKNOWN" ? "badge-warn" : "badge-neutral";
      const act = el("div", { cls: "btn-row" });
      if (st === "UNKNOWN") {
        for (const [text, delivered] of [["ถึงแล้ว…", true], ["ไม่ถึง ส่งใหม่…", false]]) {
          const b = el("button", { cls: "btn btn-ghost", text, attrs: { type: "button" } });
          b.addEventListener("click", () => void reconcileDelivery(item, delivered));
          act.appendChild(b);
        }
      }
      if (st === "DEAD_LETTER") {
        const b = el("button", { cls: "btn btn-ghost", text: "ส่งซ้ำ…", attrs: { type: "button" } });
        b.addEventListener("click", () => void retryDelivery(item));
        act.appendChild(b);
      }
      const text = (item.payload && item.payload.text) || "";
      body.appendChild(
        el("tr", null, [
          td(el("span", { text: thaiTime(item.next_attempt_at), title: item.id })),
          td(item.route_id),
          td(el("div", null, [
            badge(isTrial(item) ? "ทดลอง: ถ้าเปิดจริงจะส่ง" : label("outbox", st), cls),
            item.hold_reason ? el("div", { cls: "muted small", text: label("hold", item.hold_reason) }) : null,
          ])),
          td(String(item.attempts)),
          td(el("span", { cls: "msg-preview", text: text.length > 90 ? text.slice(0, 90) + "…" : text, title: text })),
          td(act),
        ]),
      );
    }
  }

  const BED_NUMBERS = {
    exact_internal: ["เลขตรง (ใช้ภายใน ไม่แสดงที่ไหน)", "ok"],
    rounded_fallback: ["เลขปัด (อ่านเลขตรงไม่ได้)", "warn"],
    rounded: ["เลขปัด (ยังไม่ได้ตั้งเลขตรง)", "info"],
    plain: ["เลขจาก Insight ไม่ได้ปัด", "info"],
    none: ["ไม่มีข้อมูลเตียง", "warn"],
  };
  const RELAY_WATCH = {
    watching: ["เฝ้าอยู่", "ok"],
    watching_trial: ["เฝ้าอยู่ แต่ยังไม่ส่ง LINE จริง", "info"],
    waiting: ["รอสัญญาณแรก", "info"],
    not_enabled: ["ยังไม่ได้เปิดเฝ้า", "warn"],
    old_relay: ["เครื่องช่วยส่งยังเป็นรุ่นเก่า", "warn"],
    refused: ["เครื่องช่วยส่งไม่รับสัญญาณ", "warn"],
    unreachable: ["ส่งสัญญาณไม่ถึง", "crit"],
    off: ["ไม่ใช้ (ไม่ได้ตั้งเครื่องช่วยส่ง)", "info"],
  };

  function renderHealth() {
    const h = state.health;
    const box = $("healthSummary");
    clearEl(box);
    if (!h) {
      box.appendChild(el("div", { cls: "card", text: "อ่านสถานะระบบไม่ได้" }));
      return;
    }
    const sch = h.scheduler || {};
    const src = sch.lastCollectSourceHealth;
    const srcText = !src ? "ยังไม่ได้ดึง" : src === "ok" ? "ปกติ" : "มีปัญหา (" + src + ")";
    const items = [
      ["บริการ Notify", h.status === "ok" ? "ทำงาน" : String(h.status), h.status === "ok" ? "ok" : "crit"],
      ["ตัวส่งข้อความ", h.adapter_mode === "mock" ? "จำลอง (ไม่ส่งจริง)" : String(h.adapter_mode || "-").toUpperCase(), "info"],
      ["ดึงข้อมูลล่าสุด", sch.lastCollectAt ? thaiTime(sch.lastCollectAt) + " · " + ago(sch.lastCollectAt) : "ยังไม่ได้ดึง", "info"],
      ["แหล่งข้อมูล NYFlow Insight", srcText, src && src !== "ok" ? "crit" : "ok"],
      ["ดึงพลาดติดกัน", String(sch.consecutiveCollectErrors ?? 0) + " ครั้ง", (sch.consecutiveCollectErrors || 0) > 0 ? "warn" : "ok"],
      ["การส่งข้อความ", h.sending_paused ? "หยุดส่งทั้งหมดอยู่" : "เปิด", h.sending_paused ? "warn" : "ok"],
      ["ส่งไม่ถึงหรือไม่ทราบผล", String(h.undelivered ?? 0) + " รายการ", (h.undelivered || 0) > 0 ? "crit" : "ok"],
      ["ข้อความค้างส่ง", String(h.outbox_backlog ?? 0) + (h.oldest_pending_age_sec ? " (เก่าสุด " + h.oldest_pending_age_sec + " วินาที)" : ""), (h.outbox_backlog || 0) > 0 ? "warn" : "ok"],
      ["เลขเตียงที่ใช้ตัดสิน", ...(BED_NUMBERS[sch.bedNumbers] || ["ยังไม่ได้ดึง", "info"])],
      ["เครื่องช่วยส่งเฝ้า Notify", ...(RELAY_WATCH[sch.relayWatch] || RELAY_WATCH.off)],
    ];
    for (const [k, v, tone] of items) {
      box.appendChild(el("div", { cls: "card health-item tone-" + tone }, [el("div", { cls: "kpi-label", text: k }), el("div", { cls: "health-value", text: v })]));
    }
    $("healthOutput").textContent = JSON.stringify(h, null, 2);
  }

  // ---------- load ----------
  async function loadHealth() {
    try {
      const h = await fetch("/health").then((r) => r.json());
      state.health = h;
      const mock = (h.adapter_mode || "mock") === "mock";
      $("adapterBadge").textContent = mock ? "ตัวส่ง: จำลอง" : "ตัวส่ง: " + String(h.adapter_mode).toUpperCase();
      $("adapterBadge").className = "badge " + (mock ? "badge-neutral" : "badge-live");
    } catch {
      state.health = null;
      $("adapterBadge").textContent = "ออฟไลน์";
      $("adapterBadge").className = "badge badge-crit";
    }
  }

  function setConnected(connected) {
    $("authBar").classList.toggle("hidden", connected);
    $("sessionBar").classList.toggle("hidden", !connected);
  }

  async function loadAll() {
    await loadHealth();
    if (stripHandle) stripHandle.stop();
    stripHandle = window.NYFlowAlertStrip.mount($("alertStripMount"), { baseUrl: "", token });

    if (!token) {
      setConnected(false);
      showBanner("ใส่ Notify API Token ด้านบนเพื่อเข้าใช้งาน");
      renderHealth();
      return;
    }
    setConnected(true);

    try {
      const [summary, incidents, rules, routes, deliveries] = await Promise.all([
        apiFetch("/api/v1/notify/summary"),
        apiFetch("/api/v1/notify/incidents"),
        apiFetch("/api/v1/notify/rules"),
        apiFetch("/api/v1/notify/routes").catch(() => []),
        apiFetch("/api/v1/notify/deliveries").catch(() => ({ outbox: [], logs: [] })),
      ]);
      state = Object.assign(state, { incidents, rules, routes, outbox: deliveries.outbox || [], sending: summary.sending || { paused: false } });
      showBanner("");

      const open = incidents.filter((i) => i.state === "OPEN" && !i.trial).length;
      $("kpiActive").textContent = String(summary.active_incidents ?? 0);
      $("kpiActiveSub").textContent = [open ? "ยังไม่มีคนรับ " + open : "", summary.trial_active ? "ทดลอง " + summary.trial_active : ""].filter(Boolean).join(" · ");
      $("kpiEnabled").textContent = `${summary.rules_enabled ?? 0} / ${summary.rules_total ?? 0}`;
      $("kpiUnavailable").textContent = String(summary.rules_unavailable ?? 0);
      const pending = (summary.outbox_counts?.PENDING || 0) + (summary.outbox_counts?.RETRY_WAIT || 0);
      $("kpiOutbox").textContent = String(pending);

      renderUnitCards();
      renderIncidentsTable();
      renderRules();
      renderRoutes();
      renderDeliveries();
      $("lastUpdated").textContent = "อัปเดต " + fmtTime.format(new Date()) + " น.";
    } catch (e) {
      if (e.message === "http_401" || e.message === "unauthorized") setConnected(false);
      showBanner("โหลดข้อมูลไม่ได้: " + errorText(e));
    }
    renderHealth();
  }

  // ---------- routing: #/ (unit) and #/it/<tab> ----------
  function route() {
    const m = /^#\/it(?:\/([a-z]+))?/.exec(location.hash);
    const isIt = !!m;
    const tab = isIt && IT_TABS.includes(m[1]) ? m[1] : "overview";
    $("view-unit").classList.toggle("hidden", isIt);
    $("view-it").classList.toggle("hidden", !isIt);
    $("viewLinkUnit").setAttribute("aria-current", isIt ? "false" : "page");
    $("viewLinkIt").setAttribute("aria-current", isIt ? "page" : "false");
    document.querySelectorAll(".tab").forEach((t) => {
      const on = t.dataset.tab === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("hidden", p.id !== "panel-" + tab));
  }

  const tabs = Array.from(document.querySelectorAll(".tab"));
  tabs.forEach((btn, i) => {
    btn.addEventListener("click", () => { location.hash = "#/it/" + btn.dataset.tab; });
    btn.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      location.hash = "#/it/" + next.dataset.tab;
      next.focus();
    });
  });
  window.addEventListener("hashchange", route);

  $("sendingBtn").addEventListener("click", () => void toggleSending());
  $("incidentFilter").addEventListener("change", renderIncidentsTable);
  $("deliveryFilter").addEventListener("change", renderDeliveries);

  $("connectBtn").addEventListener("click", () => {
    const val = $("tokenInput").value.trim();
    token = val;
    if (val) sessionStorage.setItem(TOKEN_KEY, val);
    else sessionStorage.removeItem(TOKEN_KEY);
    $("tokenInput").value = "";
    void loadAll();
  });
  $("tokenInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("connectBtn").click();
  });
  $("changeTokenBtn").addEventListener("click", () => {
    setConnected(false);
    $("tokenInput").focus();
  });
  $("refreshBtn").addEventListener("click", () => void loadAll());

  route();
  void loadAll();
  refreshTimer = setInterval(() => {
    if (!document.hidden && !$("actionDialog").open) void loadAll();
  }, REFRESH_MS);
})();
