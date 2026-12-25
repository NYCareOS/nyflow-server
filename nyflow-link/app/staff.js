// NYFlow Link: who is at the keyboard. Shows the name in the header, asks for the staff code and PIN when a save needs
// it, and ties every request to the person who pressed the button. Does nothing while LINK_STAFF_LOGIN is off.
window.nyStaff = function (ws, onChange) {
  const NEEDS = /^\/api\/(triage|cards|staff\/admin)\//;
  let me = null, required = null, asking = null, touchedAt = 0;
  const el = (tag, props, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const css = el('style', {textContent: `
    #staffBar { display:flex; align-items:center; gap:8px; font-size:14px; font-weight:600; flex-wrap:wrap; }
    #staffBar button, #staffBar a { border:1px solid #94a3b8; background:#fff; color:#0f172a; border-radius:8px; padding:6px 12px; min-height:40px; font:inherit; font-weight:600; text-decoration:none; display:inline-flex; align-items:center; cursor:pointer; }
    #staffBar.shift #staffName { background:#fef3c7; border:1px solid #b45309; color:#0f172a; border-radius:8px; padding:6px 12px; font-size:16px; font-weight:700; }
    #staffBar[hidden] { display:none; }
    #staffDlg { border:0; border-radius:14px; padding:22px 24px; width:min(380px,92vw); box-sizing:border-box; color:#0f172a; font-family:inherit; }
    #staffDlg::backdrop { background:#0f172a99; }
    #staffDlg h2 { margin:0 0 4px; font-size:20px; } #staffDlg p { margin:0 0 10px; color:#475569; font-size:14px; }
    #staffDlg label { display:block; margin-top:10px; font-size:14px; font-weight:600; }
    #staffDlg label[hidden] { display:none; }
    #staffDlg input { display:block; width:100%; box-sizing:border-box; margin-top:4px; min-height:48px; padding:8px 12px; font-size:20px; border:1px solid #64748b; border-radius:8px; }
    #staffDlg .pin { -webkit-text-security:disc; text-security:disc; letter-spacing:.15em; }
    #staffDlg .err { color:#b91c1c; font-weight:700; min-height:20px; margin:10px 0 0; }
    #staffDlg .row { display:flex; gap:8px; margin-top:12px; flex-wrap:wrap; }
    #staffDlg .row button { flex:1; min-height:48px; border:1px solid #94a3b8; border-radius:9px; background:#fff; color:#0f172a; font:inherit; font-weight:700; cursor:pointer; }
    #staffDlg .row button.main { background:#0f172a; color:#fff; border-color:#0f172a; }
    #staffDlg .link { border:0; background:none; color:#1d4ed8; text-decoration:underline; padding:10px 0 0; font:inherit; font-size:14px; cursor:pointer; }`});
  // Plain text fields drawn as dots: the browser on a shared machine must not offer to save the PIN.
  const field = (id, label, pin) => { const i = el('input', {id, inputMode:'numeric', autocomplete:'off', maxLength:20, className: pin ? 'pin' : ''}); return [i, el('label', {}, label, i)]; };
  const [code, codeL] = field('staffCode', 'รหัสเจ้าหน้าที่');
  const [pin, pinL] = field('staffPin', 'PIN', true);
  const [pin2, pin2L] = field('staffPin2', 'PIN ใหม่ (ตัวเลข 6 หลักขึ้นไป)', true);
  const [pin3, pin3L] = field('staffPin3', 'PIN ใหม่อีกครั้ง', true);
  const title = el('h2'), hint = el('p'), err = el('p', {className:'err', role:'alert'});
  const ok = el('button', {type:'submit', className:'main'}), no = el('button', {type:'button', textContent:'ยกเลิก'});
  const change = el('button', {type:'button', className:'link', textContent:'เปลี่ยน PIN'});
  const form = el('form', {autocomplete:'off'}, title, hint, codeL, pinL, pin2L, pin3L, err, el('div', {className:'row'}, ok, no), change);
  const dlg = el('dialog', {id:'staffDlg'}, form);
  const bar = el('div', {id:'staffBar', hidden:true});
  document.head.append(css); document.body.append(dlg);
  document.querySelector('header')?.append(bar);
  // Keys typed here are never ESI choices for the page underneath.
  dlg.addEventListener('keydown', e => e.stopPropagation());

  // Shift login: nobody is logged out by a pause, so the name has to stand out and say how long it lasts.
  const until = who => who.until ? ' (ถึง ' + new Date(who.until * 1000).toLocaleTimeString('th-TH', {hour:'2-digit', minute:'2-digit', timeZone:'Asia/Bangkok'}) + ' น.)' : '';
  function draw() {
    bar.hidden = !required; bar.classList.toggle('shift', !!(me && me.until));
    bar.replaceChildren(el('span', {id:'staffName', textContent: me ? 'ผู้บันทึก: ' + me.name + until(me) : 'ยังไม่ได้ล็อกอิน'}),
      el('button', {type:'button', id:'staffSwitch', textContent: me ? 'เปลี่ยนคน' : 'ล็อกอิน', onclick: () => me ? out().then(ask) : ask()}));
    if (me) bar.append(el('button', {type:'button', id:'staffOut', textContent:'ออก', onclick: out}));
    if (me && me.supervisor && location.pathname !== '/staff') bar.append(el('a', {href:'/staff', textContent:'บัญชีเจ้าหน้าที่'}));
  }
  function set(next) {
    const before = me; me = next; draw();
    if ((before && before.id) !== (me && me.id) && onChange) onChange(me, before);
  }
  const call = (path, body) => fetch(path, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({workstation_id: ws, ...body})}).then(r => r.json());
  async function refresh() {
    if (asking) return;
    const at = me;
    try {
      const r = await fetch('/api/staff/me').then(x => x.json());
      if (!r.ok || at !== me || asking) return;      // someone logged in or out while this was on its way
      required = r.required; set(r.staff);
    } catch {}
  }
  async function out() { try { await call('/api/staff/logout', {}); } catch {} set(null); }

  function mode(m) {
    dlg.dataset.mode = m;
    const setting = m !== 'login';
    title.textContent = setting ? 'ตั้ง PIN ใหม่' : 'ใครเป็นผู้บันทึก';
    hint.textContent = m === 'first' ? 'PIN นี้มีแต่คุณที่รู้ ใช้แทนชื่อของคุณในทุกรายการ' : 'ใช้บัญชีของตัวเองเท่านั้น ระบบจะบันทึกชื่อนี้ในทุกรายการ';
    codeL.hidden = pinL.hidden = m === 'first'; pin2L.hidden = pin3L.hidden = !setting; change.hidden = setting;
    ok.textContent = setting ? 'ตั้ง PIN และเข้าใช้งาน' : 'เข้าใช้งาน';
    (m === 'first' ? pin2 : code.value ? pin : code).focus();
  }
  // Resolves with the staff id, or null when the person cancels or walks away.
  function ask() {
    if (asking) return asking;
    asking = new Promise(done => {
      let left = setTimeout(() => dlg.close(), 60000), busy = false;
      form.oninput = () => { clearTimeout(left); left = setTimeout(() => dlg.close(), 60000); };
      for (const i of [code, pin, pin2, pin3]) i.value = '';
      err.textContent = '';
      dlg.showModal(); mode('login');
      change.onclick = () => mode('change');
      no.onclick = () => dlg.close();
      form.onsubmit = async e => {
        e.preventDefault();
        if (busy) return;
        const setting = dlg.dataset.mode !== 'login';
        if (!code.value) return code.focus();
        if (!pin.value) return pin.focus();
        if (setting && !pin2.value) return pin2.focus();
        if (setting && !pin3.value) return pin3.focus();
        if (setting && pin2.value !== pin3.value) { err.textContent = 'PIN ใหม่สองช่องไม่ตรงกัน'; pin3.value = ''; return pin3.focus(); }
        busy = true; err.textContent = ''; ok.disabled = true;
        let r;
        try { r = await call('/api/staff/login', {code: code.value, pin: pin.value, new_pin: setting ? pin2.value : null}); }
        catch { r = {ok:false, message:'ติดต่อระบบไม่ได้ ถ้ารอไม่ได้ให้ใช้กระดาษก่อน'}; }
        busy = false; ok.disabled = false;
        if (r.ok) {
          if (!dlg.open) return void call('/api/staff/logout', {}).catch(() => {});   // cancelled while the answer was on its way
          required = true; asking.who = r.staff; return dlg.close();
        }
        err.textContent = r.message || 'เข้าใช้งานไม่ได้';
        if (r.outcome === 'PIN_CHANGE_REQUIRED') { err.textContent = ''; return mode('first'); }
        if (setting && r.outcome === 'BAD_NEW_PIN') { pin2.value = pin3.value = ''; return pin2.focus(); }
        if (r.outcome) { pin.value = ''; if (dlg.dataset.mode === 'first') mode('login'); pin.focus(); }
      };
      dlg.onclose = () => {
        clearTimeout(left);
        for (const i of [code, pin, pin2, pin3]) i.value = '';
        const who = asking.who; asking = null;
        if (who) set(who);
        done(who ? who.id : null);
      };
    });
    return asking;
  }
  async function ensure() {
    if (required === null) await refresh();
    if (!required) return '';
    return asking || (me ? me.id : ask());
  }
  // POST that carries who pressed the button. body.staff_id stays with a resend, so a request pressed by one person
  // is never saved under the name of the next one. The server refuses when it does not match the login.
  async function send(path, body, ms) {
    for (;;) {
      if (NEEDS.test(path)) {
        const id = await ensure();
        if (id === null) return body.staff_id ? {ok:false, outcome:'STAFF_CHANGED', message:'ผู้ที่กดรายการนี้ต้องล็อกอินก่อน จึงจะลองบันทึกอีกครั้งได้'}
          : {ok:false, outcome:'STAFF_CANCEL', message:'ยังไม่ได้ล็อกอิน จึงยังไม่บันทึก'};
        if (id) body.staff_id ??= id;
      }
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms || 15000);
      try {
        const r = await fetch(path, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body), signal: ctl.signal});
        if (r.status === 401 && r.headers.get('X-Staff-Required') === '1') { required = true; set(null); continue; }
        const j = await r.json();
        if (j.outcome === 'STAFF_CHANGED') refresh();
        return j;
      } finally { clearTimeout(t); }
    }
  }
  const touch = () => {
    if (!me || Date.now() - touchedAt < 30000) return;
    touchedAt = Date.now(); call('/api/staff/touch', {}).catch(() => {});
  };
  addEventListener('pointerdown', touch, true); addEventListener('keydown', touch, true);
  setInterval(refresh, 15000); addEventListener('focus', refresh);
  refresh();
  return {send, ensure, refresh, get me() { return me; }, get required() { return !!required; }};
};
