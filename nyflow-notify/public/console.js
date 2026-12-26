(function () {
  "use strict";

  const TOKEN_KEY = "nyflow_notify_session_token";
  const REFRESH_MS = 30000;
  const ACTIVE_STATES = new Set(["OPEN", "ACKNOWLEDGED", "RECOVERY_PENDING"]);
  const IT_TABS = ["overview", "incidents", "rules", "routes", "deliveries", "health"];
  const SEV_RANK = { CRITICAL: 0, WARNING: 1, WATCH: 2, INFO: 3 };
  const UNIT_ORDER = ["IPD", "ER", "OPD", "INFRA", "HOSPITAL"];

  let token = sessionStorage.getItem(TOKEN_KEY) || "";
  let stripHandle = null;
  let refreshTimer = null;
  let selectedUnit = "ALL";
  const expandedAckIds = new Set();
  let state = { incidents: [], rules: [], routes: [], outbox: [], health: null, sending: { paused: false } };

  const $ = (id) => document.getElementById(id);

  // ---------- Unified Thai labels (aligned across LINE, Alert Strip, Console & LIFF) ----------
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
    scope: {
      IPD: "หอผู้ป่วยใน (IPD)",
      ER: "ห้องฉุกเฉิน (ER)",
      OPD: "ผู้ป่วยนอก (OPD)",
      INFRA: "ระบบ IT",
      HOSPITAL: "ทั้ง รพ.",
    },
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
      privacy_blocked: "ส่ง LINE ไม่ได้: ตรวจพบข้อมูลต้องห้าม",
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
  /** "LINE:<id>:<name>" from LINE button; shared admin token has no named person. */
  function ackedBy(inc) {
    const id = inc.acknowledged_by;
    if (!id) return "";
    if (id === "notify-admin") return "ผู้ดูแลระบบ (รหัสรวม)";
    const line = /^LINE:[0-9a-f-]{36}:(.+)$/.exec(id);
    return line ? line[1] + " (LINE)" : id;
  }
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
    if (mins < 60) return "ค้าง " + mins + " นาที";
    const h = Math.floor(mins / 60);
    if (h < 24) return "ค้าง " + h + " ชม. " + (mins % 60) + " นาที";
    return "ค้าง " + Math.floor(h / 24) + " วัน";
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
  const td = (content, dataLabel, cls) => {
    const attrs = dataLabel ? { "data-label": dataLabel } : undefined;
    return el("td", { cls, attrs }, [content]);
  };
  const pill = (text, cls) => el("span", { cls: "pill " + cls, text });

  function unitPill(scope) {
    return pill(label("scope", scope), "pill-unit");
  }
  function severityBadge(sev) {
    if (sev === "CRITICAL") return pill("▲ " + label("severity", sev), "pill-crit");
    if (sev === "WARNING") return pill("◆ " + label("severity", sev), "pill-warn");
    return pill("● " + label("severity", sev), "pill-ack");
  }
  function stateBadge(s) {
    if (s === "OPEN") return pill("● " + label("state", s), "pill-open");
    if (s === "ACKNOWLEDGED") return pill("✓ " + label("state", s), "pill-ack");
    if (s === "RECOVERY_PENDING") return pill("↻ " + label("state", s), "pill-rec");
    if (s === "RESOLVED") return pill("○ " + label("state", s), "pill-neutral");
    return pill(label("state", s), "pill-neutral");
  }
  function staleBadge(inc) {
    return inc.data_stale ? pill("◷ ข้อมูลล่าช้า", "pill-stale") : null;
  }
  function problemBadge(inc) {
    return inc.delivery_problem ? pill("✕ " + label("deliveryProblem", inc.delivery_problem), "pill-prob") : null;
  }

  function sevRank(sev) {
    return Object.prototype.hasOwnProperty.call(SEV_RANK, sev) ? SEV_RANK[sev] : 9;
  }
  function sortBySeverityThenAge(list) {
    return list.slice().sort((a, b) => {
      const sDiff = sevRank(a.severity) - sevRank(b.severity);
      if (sDiff !== 0) return sDiff;
      const ta = a.opened_at ? Date.parse(a.opened_at) : 0;
      const tb = b.opened_at ? Date.parse(b.opened_at) : 0;
      return ta - tb;
    });
  }

  function isItView() {
    return /^#\/it(?:\/|$)/.test(location.hash);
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

  // ---------- confirm dialog ----------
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
    if (rule.metric_key === "bed_occupancy_pct" && snap.denominator) {
      return bedsLeftText(Math.round((snap.value * snap.denominator) / 100), snap.denominator, snap.approx === true);
    }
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

  // ---------- global ribbons, header badge & IT control bar ----------
  function renderModeIndicators() {
    const h = state.health;
    const s = state.sending || { paused: false };
    const paused = Boolean(s.paused || (h && h.sending_paused));
    const mock = !h || (h.adapter_mode || "mock") === "mock";
    const pendingCount = state.outbox.filter((o) => o.state === "PENDING" || o.state === "RETRY_WAIT").length;
    const heldCount = pendingCount || (h && h.outbox_held) || 0;
    const itMode = isItView();

    const hasLiveRule = state.rules.some((r) => r.enabled && !r.dry_run);
    const rulesLoaded = token && state.rules.length > 0;

    // Header badge: reflects actual delivery posture (offline -> paused -> mock -> trial-only -> live)
    const headerBadge = $("adapterBadge");
    if (!h) {
      headerBadge.textContent = "✕ ออฟไลน์";
      headerBadge.className = "pill pill-crit";
    } else if (paused) {
      headerBadge.textContent = "⏸ หยุดส่งทั้งหมดอยู่";
      headerBadge.className = "pill pill-paused";
    } else if (mock) {
      headerBadge.textContent = "◇ ตัวส่ง: จำลอง (ไม่ส่ง LINE)";
      headerBadge.className = "pill pill-trial";
    } else if (rulesLoaded && !hasLiveRule) {
      headerBadge.textContent = "◇ โหมดทดลอง (ไม่ส่ง LINE)";
      headerBadge.className = "pill pill-trial";
    } else if (rulesLoaded) {
      headerBadge.textContent = "● กำลังส่งจริง";
      headerBadge.className = "pill pill-live";
    } else {
      headerBadge.textContent = "● ตัวส่ง: " + String(h.adapter_mode).toUpperCase();
      headerBadge.className = "pill pill-live";
    }

    // Global Paused Ribbon (visible on BOTH Unit & IT views; single resume button on IT view only)
    const pausedRibbon = $("pausedRibbon");
    pausedRibbon.classList.toggle("hidden", !paused);
    if (paused) {
      const bits = ["⏸ หยุดส่งข้อความเข้า LINE ทั้งหมดอยู่"];
      if (heldCount > 0) bits.push("พักค้าง " + heldCount + " ข้อความ");
      if (s.changed_by) bits.push("โดย " + s.changed_by);
      if (s.changed_at) bits.push("ตั้งแต่ " + thaiTime(s.changed_at));
      if (s.reason) bits.push("เหตุผล: " + s.reason);
      $("pausedRibbonText").textContent = bits.join(" · ");
      $("ribbonResumeBtn").classList.toggle("hidden", !itMode || !token);
      $("pausedRibbonItLink").classList.toggle("hidden", itMode);
    }

    // Global Trial / Mock Ribbon
    const trialActive = state.incidents.filter((i) => ACTIVE_STATES.has(i.state) && i.trial).length;
    const trialRibbon = $("trialRibbon");
    if (token && trialActive > 0) {
      trialRibbon.classList.remove("hidden");
      $("trialRibbonText").textContent =
        "◇ โหมดทดลองมี " + trialActive + " เหตุการณ์ (ยังไม่ส่ง LINE) · หน้างานแสดงเฉพาะเหตุการณ์ส่งจริงเท่านั้น";
      $("trialRibbonLink").classList.toggle("hidden", itMode);
    } else if (token && h && mock && !paused) {
      trialRibbon.classList.remove("hidden");
      $("trialRibbonText").textContent = "◇ ระบบอยู่ในโหมดจำลอง (MOCK) · ทุกข้อความจะถูกจำลองเท่านั้น ไม่ส่งออก LINE";
      $("trialRibbonLink").classList.add("hidden");
    } else {
      trialRibbon.classList.add("hidden");
    }

    // IT Control Bar (persistent across all 6 IT tabs; no duplicate resume button when paused)
    const itPill = $("itSendingPill");
    const itAdapter = $("itAdapterPill");
    if (!h) {
      itPill.textContent = "✕ ออฟไลน์";
      itPill.className = "pill pill-crit";
      itAdapter.classList.add("hidden");
    } else if (paused) {
      itPill.textContent = "⏸ หยุดส่งอยู่";
      itPill.className = "pill pill-paused";
      itAdapter.classList.remove("hidden");
      itAdapter.textContent = mock ? "◇ ตัวส่ง: จำลอง" : "● ตัวส่ง: " + String(h.adapter_mode).toUpperCase();
      itAdapter.className = "pill " + (mock ? "pill-trial" : "pill-live");
    } else if (mock) {
      itPill.textContent = "◇ โหมดจำลอง (ไม่ส่ง LINE)";
      itPill.className = "pill pill-trial";
      itAdapter.classList.add("hidden");
    } else if (rulesLoaded && !hasLiveRule) {
      itPill.textContent = "◇ ทุกกฎอยู่โหมดทดลอง";
      itPill.className = "pill pill-trial";
      itAdapter.classList.remove("hidden");
      itAdapter.textContent = "● ตัวส่ง: " + String(h.adapter_mode).toUpperCase();
      itAdapter.className = "pill pill-live";
    } else {
      itPill.textContent = "● กำลังส่งจริง";
      itPill.className = "pill pill-live";
      itAdapter.classList.remove("hidden");
      itAdapter.textContent = "● ตัวส่ง: " + String(h.adapter_mode).toUpperCase();
      itAdapter.className = "pill pill-neutral";
    }

    const enabledRules = state.rules.filter((r) => r.enabled).length;
    const totalRules = state.rules.length;
    const statsParts = [];
    if (totalRules > 0) statsParts.push("เปิดใช้ " + enabledRules + "/" + totalRules + " กฎ");
    statsParts.push("ค้างส่ง " + heldCount + " ข้อความ");
    $("itQuickStats").textContent = statsParts.join(" · ");

    const stopBtn = $("sendingBtn");
    stopBtn.classList.toggle("hidden", paused || !token);
    $("itPausedHint").classList.toggle("hidden", !paused || !token);

    const note = $("sendingNote");
    note.classList.toggle("hidden", !paused);
    note.textContent = paused
      ? "หยุดส่งทั้งหมดอยู่ ตั้งแต่ " + thaiTime(s.changed_at) + " โดย " + (s.changed_by || "-") + " · เหตุผล: " + (s.reason || "-")
      : "";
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
      noteLabel: "กำลังทำอะไร (เช่น โทรแจ้ง IT หรือเช็กเตียงจำหน่ายแล้ว)",
      noteRequired: true,
      confirmLabel: "รับทราบเหตุการณ์",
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
      title: "ปิดเหตุการณ์ด้วยตนเอง (IT)",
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

  /** IT view allows both ACK and manual close; Unit view exposes ACK only to prevent accidental closure. */
  function itIncidentButtons(inc) {
    const row = el("div", { cls: "btn-row" });
    if (inc.state === "OPEN") {
      const b = el("button", { cls: "btn btn-primary", text: "รับทราบ", attrs: { type: "button" } });
      b.addEventListener("click", () => void ackIncident(inc));
      row.appendChild(b);
    }
    if (ACTIVE_STATES.has(inc.state)) {
      const b = el("button", { cls: "btn btn-danger-outline", text: "ปิดด้วยตนเอง…", attrs: { type: "button" } });
      b.addEventListener("click", () => void resolveIncident(inc));
      row.appendChild(b);
    }
    return row;
  }

  // ---------- unit view (A3: action-first, severity-sorted, filter chips, acked accordion, no manual close) ----------
  function renderUnitFilterBar(active) {
    const bar = $("unitFilterBar");
    clearEl(bar);
    if (!active.length) {
      bar.classList.add("hidden");
      selectedUnit = "ALL";
      return;
    }
    const counts = new Map();
    for (const inc of active) counts.set(inc.scope, (counts.get(inc.scope) || 0) + 1);
    if (selectedUnit !== "ALL" && !counts.has(selectedUnit)) selectedUnit = "ALL";

    const scopes = Array.from(counts.keys()).sort((a, b) => {
      const ia = UNIT_ORDER.indexOf(a);
      const ib = UNIT_ORDER.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
    });

    const makeChip = (key, text) => {
      const btn = el("button", {
        cls: "chip",
        text,
        attrs: { type: "button", "aria-pressed": String(selectedUnit === key) },
      });
      btn.addEventListener("click", () => {
        selectedUnit = key;
        renderUnitCards();
      });
      return btn;
    };

    bar.appendChild(makeChip("ALL", "ทั้งหมด (" + active.length + ")"));
    for (const sc of scopes) {
      bar.appendChild(makeChip(sc, label("scope", sc) + " (" + counts.get(sc) + ")"));
    }
    bar.classList.remove("hidden");
  }

  function renderUnitCards() {
    const box = $("unitCards");
    clearEl(box);
    const active = state.incidents.filter((i) => ACTIVE_STATES.has(i.state) && !i.trial);

    const openAll = active.filter((i) => i.state === "OPEN");
    const ackedAll = active.filter((i) => i.state !== "OPEN");
    const critOpen = openAll.filter((i) => i.severity === "CRITICAL").length;
    const warnOpen = openAll.filter((i) => i.severity === "WARNING").length;

    if (!active.length) {
      $("unitSummary").textContent = "ไม่มีเหตุการณ์ค้าง · ทุกกฎที่เปิดใช้อยู่ในเกณฑ์ปกติ";
      renderUnitFilterBar([]);
      box.appendChild(
        el("div", { cls: "card empty-state" }, [
          el("strong", { text: "✓ ไม่มีเหตุการณ์ค้าง" }),
          el("p", { cls: "muted", text: "ทุกกฎที่เปิดใช้อยู่ในเกณฑ์ปกติ" }),
        ]),
      );
      return;
    }

    const sevDetail = [critOpen ? "วิกฤต " + critOpen : "", warnOpen ? "เฝ้าระวัง " + warnOpen : ""].filter(Boolean).join(" · ");
    const summaryBits = [
      openAll.length ? "ยังไม่มีคนรับ " + openAll.length + " รายการ" + (sevDetail ? " (" + sevDetail + ")" : "") : "ไม่มีรายการค้างรับทราบ",
      ackedAll.length ? "มีคนรับแล้ว " + ackedAll.length + " รายการ" : "",
    ].filter(Boolean);
    $("unitSummary").textContent = summaryBits.join(" · ");

    renderUnitFilterBar(active);

    const filtered = selectedUnit === "ALL" ? active : active.filter((i) => i.scope === selectedUnit);
    const openList = sortBySeverityThenAge(filtered.filter((i) => i.state === "OPEN"));
    const ackedList = sortBySeverityThenAge(filtered.filter((i) => i.state !== "OPEN"));

    // Section 1: Unacknowledged incidents (action-first cards)
    if (openList.length) {
      box.appendChild(
        el("div", { cls: "section-title" }, [
          el("span", { text: "● ยังไม่มีคนรับ — ต้องกดรับทราบ" }),
          el("span", { cls: "section-count", text: openList.length + " รายการ" }),
        ]),
      );
      const stack = el("div", { cls: "card-stack" });
      for (const inc of openList) {
        const rule = ruleById(inc.rule_id);
        const sevCls = inc.severity === "CRITICAL" ? "sev-crit" : inc.severity === "WARNING" ? "sev-warn" : "sev-info";
        const v = currentValueText(rule, inc.scope);
        const metricBox = v
          ? el("div", { cls: "icard-metric" }, [
              el("strong", { text: v }),
              el("span", { cls: "muted", text: "เกณฑ์ " + thresholdText(rule) }),
            ])
          : null;
        const ackBtn = el("button", { cls: "btn btn-primary", text: "รับทราบเหตุการณ์", attrs: { type: "button" } });
        ackBtn.addEventListener("click", () => void ackIncident(inc));

        const card = el("article", { cls: "icard " + sevCls, attrs: { id: "incident-" + inc.id } }, [
          el("div", { cls: "icard-top" }, [
            unitPill(inc.scope),
            severityBadge(inc.severity),
            stateBadge(inc.state),
            staleBadge(inc),
            problemBadge(inc),
          ]),
          el("h3", { text: ruleTitle(rule, inc.rule_id) }),
          metricBox,
          el("div", { cls: "icard-meta" }, [
            el("span", { text: "เปิดเมื่อ " + thaiTime(inc.opened_at) + " (" + ago(inc.opened_at) + ")" }),
          ]),
          el("div", { cls: "icard-actions" }, [ackBtn]),
        ]);
        stack.appendChild(card);
      }
      box.appendChild(stack);
    }

    // Section 2: Acknowledged / Recovery pending (compact collapsible rows)
    if (ackedList.length) {
      box.appendChild(
        el("div", { cls: "section-title" }, [
          el("span", { text: "✓ รับทราบแล้ว / กำลังกลับสู่ปกติ (แตะเพื่อดูรายละเอียด)" }),
          el("span", { cls: "section-count", text: ackedList.length + " รายการ" }),
        ]),
      );
      const stack = el("div", { cls: "card-stack" });
      for (const inc of ackedList) {
        const rule = ruleById(inc.rule_id);
        const v = currentValueText(rule, inc.scope);
        const who = ackedBy(inc);
        const ackText = inc.acknowledged_at
          ? (who ? "โดย " + who + " เมื่อ " : "รับทราบเมื่อ ") + thaiTime(inc.acknowledged_at) + " ▾"
          : label("state", inc.state) + " ▾";

        const det = el("details", { cls: "ack-row", attrs: { id: "incident-" + inc.id } });
        if (expandedAckIds.has(inc.id)) det.open = true;
        det.addEventListener("toggle", () => {
          if (det.open) expandedAckIds.add(inc.id);
          else expandedAckIds.delete(inc.id);
        });

        const summary = el("summary", null, [
          el("span", { cls: "ack-row-lead" }, [
            unitPill(inc.scope),
            severityBadge(inc.severity),
            stateBadge(inc.state),
            staleBadge(inc),
            problemBadge(inc),
            el("span", { cls: "ack-row-title", text: ruleTitle(rule, inc.rule_id) }),
          ]),
          el("span", { cls: "ack-row-who", text: ackText }),
        ]);

        const detailText =
          (v ? v : label("state", inc.state)) +
          " · เกณฑ์ " + thresholdText(rule) +
          " · เปิด " + thaiTime(inc.opened_at) + " (" + ago(inc.opened_at) + ")";
        const body = el("div", { cls: "ack-row-body" }, [
          el("div", { cls: "icard-metric" }, [
            el("strong", { text: v || label("state", inc.state) }),
            el("span", { cls: "muted", text: "เกณฑ์ " + thresholdText(rule) + " · เปิด " + thaiTime(inc.opened_at) + " (" + ago(inc.opened_at) + ")" }),
          ]),
          el("div", { cls: "muted small", text: "ระบบยังเฝ้าต่อและจะปิดเหตุการณ์เองเมื่อค่ากลับสู่ปกติ" }),
        ]);
        det.appendChild(summary);
        det.appendChild(body);
        det.dataset.summary = detailText;
        stack.appendChild(det);
      }
      box.appendChild(stack);
    }
  }

  // ---------- IT view ----------
  function renderIncidentsTable() {
    const body = $("incidentsBody");
    clearEl(body);
    const f = $("incidentFilter").value;
    const list = state.incidents
      .filter((i) => (f === "all" ? true : f === "active" ? ACTIVE_STATES.has(i.state) : i.state === f))
      .slice()
      .sort((a, b) => {
        const aAct = ACTIVE_STATES.has(a.state) ? 0 : 1;
        const bAct = ACTIVE_STATES.has(b.state) ? 0 : 1;
        if (aAct !== bAct) return aAct - bAct;
        const openDiff = (a.state === "OPEN" ? 0 : 1) - (b.state === "OPEN" ? 0 : 1);
        if (openDiff !== 0) return openDiff;
        const sDiff = sevRank(a.severity) - sevRank(b.severity);
        if (sDiff !== 0) return sDiff;
        return (Date.parse(b.opened_at || 0) || 0) - (Date.parse(a.opened_at || 0) || 0);
      });

    if (!list.length) {
      const c = td("ไม่มีเหตุการณ์ในตัวกรองนี้", null, "table-empty");
      c.colSpan = 7;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const inc of list) {
      const rule = ruleById(inc.rule_id);
      const rowCls = ACTIVE_STATES.has(inc.state)
        ? inc.severity === "CRITICAL"
          ? "sev-crit"
          : inc.severity === "WARNING"
            ? "sev-warn"
            : ""
        : "is-off";
      const who = ackedBy(inc);
      const ackLabel = inc.acknowledged_at ? thaiTime(inc.acknowledged_at) + (who ? " · " + who : "") : "-";
      const statusCell = el("div", { cls: "pill-row" }, [
        stateBadge(inc.state),
        inc.trial ? pill("◇ ทดลอง", "pill-trial") : null,
        staleBadge(inc),
        problemBadge(inc),
      ]);
      const actions = itIncidentButtons(inc);
      body.appendChild(
        el("tr", { cls: rowCls }, [
          td(el("strong", { text: ruleTitle(rule, inc.rule_id), title: inc.rule_id }), "กฎ", "cell-primary"),
          td(unitPill(inc.scope), "หน่วย"),
          td(severityBadge(inc.severity), "ระดับ"),
          td(statusCell, "สถานะ"),
          td(el("span", { text: thaiTime(inc.opened_at), title: ago(inc.opened_at) }), "เปิดเมื่อ"),
          td(ackLabel, "รับทราบเมื่อ"),
          td(actions.childElementCount ? actions : el("span", { cls: "muted small", text: "-" }), "จัดการ", "cell-actions"),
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
          ["ตอนนี้", r.dry_run ? "เปิด · ทดลอง (ไม่ส่ง LINE)" : "เปิด · ส่งจริง"],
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
          ["โหมดหลังเปิด", r.dry_run ? "ทดลอง (ไม่ส่ง LINE)" : "ส่งจริง"],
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
      const c = td("ยังไม่มีกฎ", null, "table-empty");
      c.colSpan = 6;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const r of state.rules) {
      const rowCls = !r.enabled ? "is-off" : r.dry_run ? "is-trial" : "is-live";
      const nameCell = el("div", null, [
        el("strong", { text: r.name }),
        el("div", { cls: "muted small", text: r.id + " · รุ่นที่ " + r.revision }),
      ]);
      const avail = r.data_available
        ? pill("✓ พร้อม", "pill-rec")
        : el("span", { cls: "pill pill-stale", text: "○ ยังไม่มีข้อมูล", title: r.unavailable_reason || "" });
      const status = !r.enabled
        ? pill("○ ปิดอยู่", "pill-neutral")
        : r.dry_run
          ? pill("◇ เปิด · ทดลอง (ไม่ส่ง LINE)", "pill-trial")
          : pill("● เปิด · ส่งจริง", "pill-live");

      const row = el("div", { cls: "btn-row" });
      if (r.comparator !== "SCHEDULE" && r.data_available) {
        const dry = el("button", { cls: "btn", text: "ทดลองค่า…", attrs: { type: "button" } });
        dry.addEventListener("click", () => void dryRunRule(r));
        row.appendChild(dry);
      }
      const toggle = el("button", {
        cls: "btn " + (r.enabled ? "btn-danger-outline" : ""),
        text: !r.data_available && !r.enabled ? "เปิดกฎไม่ได้ (รอข้อมูล)" : r.enabled ? "ปิดกฎ…" : "เปิดกฎ…",
        attrs: { type: "button" },
      });
      if (!r.data_available && !r.enabled) {
        toggle.disabled = true;
        toggle.title = "เปิดไม่ได้: ยังไม่มีข้อมูลให้ตรวจ";
        toggle.setAttribute("aria-description", "เปิดไม่ได้เพราะยังไม่มีข้อมูลให้ตรวจ");
      }
      toggle.addEventListener("click", () => void toggleRule(r));
      row.appendChild(toggle);

      const unitInfo = el("div", { cls: "pill-row" }, [
        unitPill(r.scope),
        el("span", { cls: "muted small", text: label("module", r.module) }),
      ]);

      body.appendChild(
        el("tr", { cls: rowCls }, [
          td(nameCell, "กฎ", "cell-primary"),
          td(unitInfo, "หน่วย"),
          td(thresholdText(r), "เกณฑ์"),
          td(avail, "ข้อมูล"),
          td(status, "สถานะ"),
          td(row, "จัดการ", "cell-actions"),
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
      const c = td("ยังไม่มีปลายทาง", null, "table-empty");
      c.colSpan = 6;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const rt of state.routes) {
      const rowCls = !rt.enabled ? "is-off" : rt.sandbox ? "is-trial" : "is-live";
      const btn = el("button", { cls: "btn", text: "ส่งทดสอบ…", attrs: { type: "button" } });
      if (!rt.sandbox || !rt.enabled) {
        btn.disabled = true;
        btn.title = !rt.sandbox ? "ทดสอบได้เฉพาะปลายทางทดสอบ" : "ปลายทางนี้ปิดอยู่";
      }
      btn.addEventListener("click", () => void testRoute(rt));
      body.appendChild(
        el("tr", { cls: rowCls }, [
          td(el("div", null, [el("strong", { text: rt.destination_ref }), el("div", { cls: "muted small", text: rt.id })]), "ปลายทาง", "cell-primary"),
          td(unitPill(rt.unit), "หน่วย"),
          td((rt.severity_filter || []).map((s) => label("severity", s)).join(", ") || "-", "ระดับที่ส่ง"),
          td(rt.sandbox ? pill("◇ ทดสอบ", "pill-trial") : pill("● ใช้งานจริง", "pill-live"), "ประเภท"),
          td(rt.enabled ? pill("✓ เปิด", "pill-rec") : pill("○ ปิด", "pill-neutral"), "สถานะ"),
          td(btn, "ทดสอบ", "cell-actions"),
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
      confirmLabel: pause ? "หยุดส่งทั้งหมด" : "เปิดส่งอีกครั้ง",
      danger: pause,
    });
    if (!ans) return;
    try {
      await apiFetch("/api/v1/notify/sending", {
        method: "POST",
        body: JSON.stringify({ paused: pause, reason: ans.note }),
      });
      toast(pause ? "หยุดส่งทั้งหมดแล้ว" : "เปิดส่งข้อความแล้ว");
      await loadAll();
    } catch (e) {
      await loadAll();
      showBanner("เปลี่ยนสถานะการส่งไม่สำเร็จ: " + errorText(e));
    }
  }

  function renderDeliveries() {
    const body = $("deliveriesBody");
    clearEl(body);
    const isTrial = (i) => i.state === "SIMULATED";
    const f = $("deliveryFilter").value;
    const list = state.outbox.filter((i) => (f === "all" ? true : f === "trial" ? isTrial(i) : !isTrial(i)));
    $("deliveryCount").textContent = `ส่งจริง ${state.outbox.filter((i) => !isTrial(i)).length} · ทดลอง ${state.outbox.filter(isTrial).length} (จากรายการล่าสุดที่โหลดมา)`;
    if (!list.length) {
      const c = td(state.outbox.length ? "ไม่มีรายการในตัวกรองนี้" : "ยังไม่มีรายการส่ง", null, "table-empty");
      c.colSpan = 6;
      body.appendChild(el("tr", null, [c]));
      return;
    }
    for (const item of list) {
      const st = item.state;
      const cls =
        st === "ACCEPTED_BY_PROVIDER"
          ? "pill-rec"
          : st === "DEAD_LETTER"
            ? "pill-crit"
            : st === "UNKNOWN"
              ? "pill-warn"
              : isTrial(item)
                ? "pill-trial"
                : "pill-neutral";
      const rowCls = st === "DEAD_LETTER" ? "sev-crit" : st === "UNKNOWN" ? "sev-warn" : isTrial(item) ? "is-trial" : "";
      const act = el("div", { cls: "btn-row" });
      if (st === "UNKNOWN") {
        for (const [text, delivered] of [["ถึงแล้ว…", true], ["ไม่ถึง ส่งใหม่…", false]]) {
          const b = el("button", { cls: "btn " + (delivered ? "" : "btn-danger-outline"), text, attrs: { type: "button" } });
          b.addEventListener("click", () => void reconcileDelivery(item, delivered));
          act.appendChild(b);
        }
      }
      if (st === "DEAD_LETTER") {
        const b = el("button", { cls: "btn", text: "ส่งซ้ำ…", attrs: { type: "button" } });
        b.addEventListener("click", () => void retryDelivery(item));
        act.appendChild(b);
      }
      const text = (item.payload && item.payload.text) || "";
      const stText = isTrial(item) ? "◇ ทดลอง: ถ้าเปิดจริงจะส่ง" : label("outbox", st);
      body.appendChild(
        el("tr", { cls: rowCls }, [
          td(el("strong", { text: thaiTime(item.next_attempt_at), title: item.id }), "เวลา", "cell-primary"),
          td(item.route_id, "ปลายทาง"),
          td(
            el("div", null, [
              pill(stText, cls),
              item.hold_reason ? el("div", { cls: "muted small", text: label("hold", item.hold_reason) }) : null,
            ]),
            "สถานะ",
          ),
          td(String(item.attempts), "ครั้งที่ลอง"),
          td(el("span", { cls: "msg-preview", text: text.length > 90 ? text.slice(0, 90) + "…" : text, title: text }), "ข้อความ"),
          td(act.childElementCount ? act : el("span", { cls: "muted small", text: "-" }), "จัดการ", "cell-actions"),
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
    } catch {
      state.health = null;
    }
    renderModeIndicators();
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
      renderModeIndicators();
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
      const activeTotal = summary.active_incidents ?? 0;
      $("kpiActive").textContent = String(activeTotal);
      $("kpiActiveSub").textContent = [open ? "ยังไม่มีคนรับ " + open : "", summary.trial_active ? "ทดลอง " + summary.trial_active : ""].filter(Boolean).join(" · ");
      $("kpiEnabled").textContent = `${summary.rules_enabled ?? 0} / ${summary.rules_total ?? 0}`;
      $("kpiUnavailable").textContent = String(summary.rules_unavailable ?? 0);
      const pending = (summary.outbox_counts?.PENDING || 0) + (summary.outbox_counts?.RETRY_WAIT || 0);
      $("kpiOutbox").textContent = String(pending);
      $("tab-incidents").textContent = activeTotal > 0 ? "เหตุการณ์ (" + activeTotal + ")" : "เหตุการณ์";

      renderModeIndicators();
      renderUnitCards();
      renderIncidentsTable();
      renderRules();
      renderRoutes();
      renderDeliveries();
      $("lastUpdated").textContent = "อัปเดต " + fmtTime.format(new Date()) + " น.";
    } catch (e) {
      if (e.message === "http_401" || e.message === "unauthorized") setConnected(false);
      renderModeIndicators();
      showBanner("โหลดข้อมูลไม่ได้: " + errorText(e));
    }
    renderHealth();
  }

  // ---------- routing: #/ (unit default) and #/it/<tab> ----------
  function route() {
    const m = /^#\/it(?:\/([a-z]+))?/.exec(location.hash);
    const isIt = !!m;
    const tab = isIt && IT_TABS.includes(m[1]) ? m[1] : "overview";
    $("view-unit").classList.toggle("hidden", isIt);
    $("view-it").classList.toggle("hidden", !isIt);
    // Option B3: hide duplicate Alert Strip on Unit view; show compact expandable B1 strip on IT view
    $("alertStripMount").classList.toggle("hidden", !isIt);
    $("viewLinkUnit").setAttribute("aria-current", isIt ? "false" : "page");
    $("viewLinkIt").setAttribute("aria-current", isIt ? "page" : "false");
    document.querySelectorAll(".tab").forEach((t) => {
      const on = t.dataset.tab === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("hidden", p.id !== "panel-" + tab));
    renderModeIndicators();
  }

  const tabs = Array.from(document.querySelectorAll(".tab"));
  tabs.forEach((btn, i) => {
    btn.addEventListener("click", () => { location.hash = "#/it/" + btn.dataset.tab; });
    btn.addEventListener("keydown", (e) => {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (i + tabs.length - 1) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx === -1) return;
      e.preventDefault();
      const next = tabs[nextIdx];
      location.hash = "#/it/" + next.dataset.tab;
      next.focus();
    });
  });
  window.addEventListener("hashchange", route);

  $("sendingBtn").addEventListener("click", () => void toggleSending());
  $("ribbonResumeBtn").addEventListener("click", () => void toggleSending());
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
