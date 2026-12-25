// ตัวควบคุมโหมดเลขเต็มสำหรับหน้า /details และ /journey
// รองรับทั้งสิทธิ์บัญชี nyflow เดิม (FULL_COUNT_ALLOW_VIEW_USER=true) และสิทธิ์รายบุคคล (FULL_COUNT_USERS)
// ซ่อนปุ่มอัตโนมัติเมื่อเซิร์ฟเวอร์ปิดไว้, ปิดเลขเต็มทันทีเมื่อเปิดโหมดทีวี และไม่เก็บข้อมูลไว้ใน localStorage
(() => {
  const listeners = new Set();
  let state = { enabled: false, active: false, user: null, via: null, hasUsers: false, remainingMs: 0, checkedAt: 0 };
  let pausedViewUser = false; // ใช้เฉพาะโหมด view_user เมื่อผู้ใช้กดสลับไปดูแบบปกปิดหรือเปิดโหมดทีวีชั่วคราว
  let mounted = false, modalEl = null, slotEl = null;

  const isEffectiveActive = () => Boolean(state.enabled && state.active && !(state.via === "view_user" && pausedViewUser));
  const emit = () => listeners.forEach(fn => { try { fn(api.snapshot()); } catch { /* noop */ } });

  const leftText = () => {
    if (!isEffectiveActive() || state.via === "view_user" || !state.remainingMs) return "";
    const left = Math.max(0, state.remainingMs - (Date.now() - state.checkedAt));
    const min = Math.max(1, Math.ceil(left / 60000));
    return `เหลือ ${min} นาที`;
  };

  function ensureSlot() {
    if (mounted) return;
    const right = document.querySelector(".tb-right");
    if (!right) return;
    slotEl = document.createElement("span");
    slotEl.className = "full-slot";
    slotEl.id = "fullSlot";
    const tvBtn = document.getElementById("tvBtn");
    if (tvBtn && tvBtn.parentNode === right) right.insertBefore(slotEl, tvBtn);
    else right.appendChild(slotEl);
    mounted = true;
  }

  function renderSlot() {
    ensureSlot();
    if (!slotEl) return;
    if (!state.enabled) { slotEl.innerHTML = ""; return; }
    if (isEffectiveActive()) {
      const outLabel = state.via === "view_user" ? "ดูแบบปกปิด" : "ออกจากเลขเต็ม";
      slotEl.innerHTML = `<span class="full-pill" title="กำลังแสดงตัวเลขเต็ม (บันทึกประวัติการเข้าดู)">เลขเต็ม · <strong id="fullUser"></strong> <small id="fullLeft"></small></span><button type="button" class="tb-action full-out" id="fullOutBtn">${outLabel}</button>`;
      slotEl.querySelector("#fullUser").textContent = state.user || "";
      slotEl.querySelector("#fullLeft").textContent = leftText();
      slotEl.querySelector("#fullOutBtn").addEventListener("click", () => api.logout());
    } else {
      slotEl.innerHTML = `<button type="button" class="tb-action full-btn" id="fullBtn">โหมดเลขเต็ม</button>`;
      slotEl.querySelector("#fullBtn").addEventListener("click", () => {
        if (state.via === "view_user") {
          if (document.body.classList.contains("tv")) window.nyflowShell?.setTV(false);
          pausedViewUser = false;
          renderSlot();
          emit();
        } else {
          openModal();
        }
      });
    }
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.remove();
    modalEl = null;
    document.getElementById("fullBtn")?.focus();
  }

  function openModal() {
    if (modalEl) return;
    if (document.body.classList.contains("tv")) window.nyflowShell?.setTV(false);
    modalEl = document.createElement("div");
    modalEl.className = "full-modal";
    modalEl.innerHTML = `<div class="full-dialog" role="dialog" aria-modal="true" aria-labelledby="fullDlgTitle">
      <div class="full-dlg-head"><h2 id="fullDlgTitle">เข้าสู่โหมดเลขเต็ม (เฉพาะผู้มีสิทธิ์)</h2><button type="button" class="full-x" aria-label="ปิด">✕</button></div>
      <p class="mut">แสดงตัวเลขจริงทุกช่องโดยไม่ปัดเศษและไม่ซ่อนกลุ่ม 1–4 · ยังไม่มีชื่อ, HN หรือ VN · ระบบบันทึกชื่อผู้ใช้และเวลาเปิดดูทุกครั้ง และรายงานที่ส่งออก (PDF/CSV/PNG) ยังคงเป็นแบบปกปิดเสมอ</p>
      <form id="fullForm" novalidate>
        <label class="fld"><span>ชื่อผู้ใช้รายบุคคล</span><input id="fullInUser" name="user" autocomplete="username" required></label>
        <label class="fld"><span>รหัสผ่าน</span><input id="fullInPass" name="password" type="password" autocomplete="current-password" required></label>
        <div class="msg bad" id="fullErr" hidden></div>
        <div class="full-actions">
          <button type="button" class="cmp-btn" id="fullCancel">ยกเลิก</button>
          <button type="submit" class="cmp-btn cmp-go" id="fullSubmit">เข้าสู่โหมดเลขเต็ม</button>
        </div>
      </form>
    </div>`;
    document.body.appendChild(modalEl);
    const errEl = modalEl.querySelector("#fullErr"), userIn = modalEl.querySelector("#fullInUser"), passIn = modalEl.querySelector("#fullInPass"), subBtn = modalEl.querySelector("#fullSubmit");
    modalEl.querySelector(".full-x").addEventListener("click", closeModal);
    modalEl.querySelector("#fullCancel").addEventListener("click", closeModal);
    modalEl.addEventListener("click", e => { if (e.target === modalEl) closeModal(); });
    modalEl.addEventListener("keydown", e => { if (e.key === "Escape") closeModal(); });
    modalEl.querySelector("#fullForm").addEventListener("submit", async e => {
      e.preventDefault();
      errEl.hidden = true;
      const user = userIn.value.trim(), password = passIn.value;
      if (!user || !password) { errEl.textContent = "กรอกชื่อผู้ใช้และรหัสผ่านให้ครบ"; errEl.hidden = false; return; }
      subBtn.disabled = true;
      try {
        const r = await fetch("/api/full/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-NYFlow-Full": "1" },
          body: JSON.stringify({ user, password }),
          cache: "no-store",
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          errEl.textContent = data.error || "เข้าสู่ระบบไม่สำเร็จ";
          errEl.hidden = false;
          passIn.value = "";
          passIn.focus();
          return;
        }
        pausedViewUser = false;
        state = { enabled: true, active: true, user: data.user, via: data.via || "session", hasUsers: true, remainingMs: data.remainingMs || 0, checkedAt: Date.now() };
        closeModal();
        renderSlot();
        emit();
      } catch {
        errEl.textContent = "ติดต่อเซิร์ฟเวอร์ไม่ได้ ลองใหม่อีกครั้ง";
        errEl.hidden = false;
      } finally {
        subBtn.disabled = false;
      }
    });
    userIn.focus();
  }

  async function refreshStatus(notify = false) {
    try {
      const r = await fetch("/api/full/status", { cache: "no-store" });
      if (!r.ok) return;
      const d = await r.json();
      const prevEff = isEffectiveActive();
      const prevUser = state.user;
      const prevEn = state.enabled;
      const inTv = document.body.classList.contains("tv");
      if (d.via === "view_user" && inTv) pausedViewUser = true;
      state = {
        enabled: Boolean(d.enabled),
        active: Boolean(d.active),
        user: d.user || null,
        via: d.via || null,
        hasUsers: Boolean(d.hasUsers),
        remainingMs: d.remainingMs || 0,
        checkedAt: Date.now(),
      };
      renderSlot();
      const changed = prevEff !== isEffectiveActive() || prevUser !== state.user || prevEn !== state.enabled;
      if (notify && changed) emit();
    } catch { /* ignore */ }
  }

  const api = {
    snapshot: () => ({ ...state, active: isEffectiveActive() }),
    isActive: () => isEffectiveActive(),
    user: () => (isEffectiveActive() ? state.user : null),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    syncAvailable(on) {
      if (typeof on !== "boolean") return;
      if (state.enabled !== on) {
        state.enabled = on;
        if (!on) { state.active = false; state.user = null; state.via = null; pausedViewUser = false; }
        renderSlot();
      }
    },
    syncSession(info) {
      if (!info) return;
      state.enabled = true;
      state.active = true;
      state.user = info.user || state.user;
      if (info.via) state.via = info.via;
      if (typeof info.remainingMs === "number") { state.remainingMs = info.remainingMs; state.checkedAt = Date.now(); }
      renderSlot();
    },
    expire() {
      if (!isEffectiveActive()) return;
      if (state.via === "view_user") {
        pausedViewUser = true;
      } else {
        state.active = false;
        state.user = null;
        state.remainingMs = 0;
      }
      renderSlot();
      emit();
    },
    async logout() {
      if (state.via === "view_user") {
        pausedViewUser = true;
        renderSlot();
        emit();
        return;
      }
      try { await fetch("/api/full/logout", { method: "POST", headers: { "X-NYFlow-Full": "1" }, cache: "no-store" }); } catch { /* noop */ }
      state.active = false;
      state.user = null;
      state.remainingMs = 0;
      renderSlot();
      emit();
    },
    ready: refreshStatus(false),
  };

  // โหมดทีวีต้องไม่แสดงเลขเต็ม: ถ้ากดเปิดโหมดทีวี ให้สลับกลับโหมดปกปิดทันที
  document.getElementById("tvBtn")?.addEventListener("click", () => {
    if (document.body.classList.contains("tv") && isEffectiveActive()) api.logout();
  });

  // นับถอยหลังอายุเซสชันรายบุคคล และตรวจซ้ำเมื่อสลับแท็บกลับมา
  setInterval(() => {
    if (!isEffectiveActive() || state.via === "view_user" || !state.remainingMs) return;
    const left = state.remainingMs - (Date.now() - state.checkedAt);
    if (left <= 0) api.expire();
    else {
      const el = document.getElementById("fullLeft");
      if (el) el.textContent = leftText();
    }
  }, 15000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.enabled) refreshStatus(true);
  });

  window.nyflowFull = api;
})();
