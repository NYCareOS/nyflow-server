// Browser scenarios for the guards inside triage.html. Loaded by /__run on scripts/fault_proxy.py.
// Triage page and registration page. Each scenario runs on the real page (must pass), then with its guard cut out (must fail).
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = (path, body) => fetch(path, body === undefined ? {} : {method:'POST', body:JSON.stringify(body)}).then(r => r.json());
const fault = f => api('/__fault', f || null);
const ok = (c, info) => { if (!c) throw new Error(String(info)); };
let n = 0;
const newUid = () => 'E' + Date.now().toString(16).slice(-6).toUpperCase() + (n++ % 16).toString(16).toUpperCase();
async function card(level = null) { const uid = newUid(), r = await api('/api/cards/register', {uid, label:'UI-' + uid, level}); ok(r.ok, 'card ' + r.message); return uid; }

async function page(cut, path = '/triage') {
  const ws = 'WS-UI-' + newUid(), f = document.createElement('iframe');
  f.style = 'width:1200px;height:760px'; document.getElementById('f').replaceChildren(f);
  const P = {ws, f, async load() {
    f.src = path + '?ws=' + ws + '&cut=' + encodeURIComponent(JSON.stringify(cut || [])) + '&n=' + newUid();
    await new Promise(r => { f.onload = r; });
    const reg = path === '/';
    ok(f.contentWindow.eval(reg ? 'typeof doBind' : 'typeof show') === 'function', f.contentDocument.body.innerText.slice(0, 150));
    for (let t = 0; !P.ev(reg ? 'es.readyState === 1' : 'live && !!bridge'); t++) {  // bridge: the page's own first health answer must not land on top of readerReady()
      ok(t < 160, 'page not connected'); await sleep(25); }
  },
  ev: s => f.contentWindow.eval(s),
  mode: () => P.ev('S.mode'),
  $: id => f.contentDocument.getElementById(id),
  title: () => P.$('title').textContent,
  esi: k => f.contentDocument.querySelector(`.esi[data-n="${k}"]`).click(),
  btn(t) { const b = [...f.contentDocument.querySelectorAll('#actions button')].find(x => x.textContent.includes(t)); ok(b, 'no button ' + t + ' in ' + P.mode()); b.click(); },
  key: (k, extra) => f.contentDocument.dispatchEvent(new f.contentWindow.KeyboardEvent('keydown', {key:k, bubbles:true, cancelable:true, ...extra})),
  tap: uid => api('/api/demo/tap', {workstation_id:ws, card_uid:uid, view:'triage'}),
  async until(fn, why, ms = 4000) { for (let t = 0; t < ms; t += 25) { if (fn()) return; await sleep(25); } throw new Error(why + ' (mode ' + P.mode() + ', ' + P.title() + ')'); },
  mine: async () => { const r = await api('/api/triage/recent'); return r.recent; }};
  await P.load();
  return P;
}
const seen = async uid => { const c = await api('/api/demo/tap', {workstation_id:'WS-UI-LOOK', card_uid:uid, view:'triage'}); return c.encounter ? c.encounter.history.map(h => h.esi).reverse().join() : 'free'; };
// ผู้ป่วยสมมติที่คัดกรองแล้วพร้อมบัตร มาถึงเมื่อ min นาทีก่อน
const back = min => min ? {triaged_at:new Date(Date.now() - min * 60000).toISOString()} : {};
async function patient(esi = 3, min = 0) { const uid = await card(), r = await api('/api/triage/record', {workstation_id:'WS-UI-LOOK', card_uid:uid, esi, ...back(min), idempotency_key:'ui-pt-' + uid}); ok(r.ok, r.message); return {uid, enc:r.encounter_id}; }
const HN = '000012345', HN2 = '000099999';
const regStatus = async p => (await api('/api/triage/case?id=' + p.enc)).encounter.registration_status;
const typeIn = (P, id, v) => { P.$(id).value = v; P.$(id).dispatchEvent(new P.f.contentWindow.Event('input', {bubbles:true})); };
async function openBind(P, p) { await P.tap(p.uid); await P.until(() => P.mode() === 'card' && P.ev('S.card.card_uid') === p.uid, 'no card'); }
// เคสที่ถูกถามสาเหตุเกิน 2 ชม.
async function late(P) {
  P.reason = c => P.f.contentDocument.querySelector(`#delayChips [data-code="${c}"]`).click();
  P.disp = d => P.f.contentDocument.querySelector(`[data-disp="${d}"]`).click();
  const a = await patient(); await openBind(P, a); P.ev("show({...S, showDepart:true, requireDelay:true, delayMins:150}, 90)"); return a;
}
async function findHn(P, hn) { typeIn(P, 'bindHn', hn); P.$('btnBindLookup').click(); await P.until(() => P.ev('bindState.hn') === hn, 'lookup'); }
async function regTap(P, p) { await api('/api/demo/tap', {workstation_id:P.ws, card_uid:p.uid, view:'registration'}); for (let t = 0; P.ev('sess && sess.card_label') !== 'UI-' + p.uid; t++) { ok(t < 160, 'no tap on registration'); await sleep(25); } }
// ชื่อเตียงมาจาก LINK_ER_BEDS ของชุดทดสอบ (ชื่อสมมติอย่างน้อย 2 ชื่อ)
let BEDS = [];
const bedBtn = (P, name) => [...P.$('bedChips').children].find(b => b.textContent === name);
const pickedBeds = P => [...P.$('bedChips').children].filter(b => b.classList.contains('sel') && b.getAttribute('aria-pressed') === 'true').map(b => b.textContent).join();
async function pickBed(P, name) { await P.until(() => bedBtn(P, name), 'no bed button ' + name); bedBtn(P, name).click(); return name; }
const fakeHealth = (P, h) => { const w = P.f.contentWindow, real = w.fetch; w.fetch = (u, o) => String(u).startsWith('/api/health') ? Promise.resolve(new w.Response(JSON.stringify(h))) : real.call(w, u, o); return P.ev('health()'); };
const bedCount = async bed => (await api('/api/triage/open-cases')).cases.filter(x => !x.card_label && x.bed_label === bed).length;

// เคสไม่มีบัตรที่ค้างจากสถานการณ์ก่อนหน้า ทำให้จอถามเรื่องเคสซ้ำ จึงปิดให้หมดก่อนเริ่มแต่ละครั้ง
async function clearNoCard() {
  for (const x of (await api('/api/triage/open-cases')).cases.filter(x => !x.card_label)) {
    const r = await api('/api/triage/depart-case', {workstation_id:'WS-UI-LOOK', encounter_id:x.encounter_id, disposition:'discharge', expected_card_id:null, delay_reason:'wait_bed', idempotency_key:'ui-clear-' + x.encounter_id}); ok(r.ok, 'ปิดเคสค้างไม่ได้ ' + r.message); }
}
async function noCard(P, esi, min = 0) {
  const r = await api('/api/triage/record-no-card', {workstation_id:'WS-UI-LOOK', esi, ...back(min), idempotency_key:'ui-twin-' + newUid()}); ok(r.ok, r.message);
  await P.until(() => P.ev(`openCases.some(x => x.encounter_id === '${r.encounter_id}')`), 'not listed', 8000);
  return r.encounter_id;
}
// เครื่องอ่านพร้อม: ตอบแทน /api/health เฉพาะในหน้าที่ทดสอบ เพื่อไม่ต้องรู้รหัสของเครื่องอ่าน
async function readerReady(P) {
  await fakeHealth(P, {ok:true, bridge:{online:true}}); ok(P.$('reader').textContent === 'เครื่องอ่านพร้อม', P.$('reader').textContent);
}
const noCards = async () => (await api('/api/triage/open-cases')).cases.filter(x => !x.card_label).length;
const cardOf = async enc => (await api('/api/triage/open-cases')).cases.find(x => x.encounter_id === enc)?.card_label;

// ทำให้เคสในรายการเก่า 11 นาที และไม่ให้การโหลดรายการรอบถัดไปมาทับ
const AGED = 'listShown = Infinity; openCases.forEach(x => { x.triaged_at = new Date(Date.now() + clockSkew - 11 * 60000).toISOString(); })';

// รายการฝั่งขวา: แถวของเคส, ป้ายเวลาที่อยู่ใน ER, ลำดับจากบนลงล่าง
const rowOf = (P, enc) => P.f.contentDocument.querySelector(`.side [data-case="${enc}"]`).closest('.item');
const stayOf = (P, enc) => rowOf(P, enc).querySelector('[data-since]');
const orderIn = (P, box, encs) => [...P.$(box).querySelectorAll('[data-case]')].map(b => b.dataset.case).filter(id => encs.includes(id)).join();
// เวลาของหน้าที่ทดสอบเดินต่างจากเวลาจริง (นาที)
const moveClock = (P, min) => P.ev(`(() => { const real = Date.now.bind(Date); Date.now = () => real() + ${min} * 60000; })()`);

const CASES = [
  ['side_longest_first', 'ฝั่งขวา: คนที่อยู่นานสุดต้องอยู่บนสุด ทั้งกล่องรอเชื่อมบัตรและกล่องอยู่ใน ER',
   [["const longestFirst = (a, b) => new Date(a.arrived_at) - new Date(b.arrived_at);", "const longestFirst = () => 0;"]], async P => {
    const w = [], c = []; for (const m of [20, 50, 5]) { w.push(await noCard(P, 4, m)); c.push((await patient(4, m)).enc); } await P.ev('loadLists()');
    ok(orderIn(P, 'waiting', w) === [w[1], w[0], w[2]].join(), 'รอเชื่อมบัตรเรียงผิด'); ok(orderIn(P, 'openList', c) === [c[1], c[0], c[2]].join(), 'อยู่ใน ER เรียงผิด'); }],
  ['side_late_mark', 'ฝั่งขวา: อยู่ครบ 120 นาทีขึ้นสีเตือน 119 นาทียังไม่ขึ้น',
   [["min >= LATE_MIN ? 'tag late'", "min > LATE_MIN ? 'tag late'"]], async P => {
    const a = await noCard(P, 3, 119), b = await noCard(P, 3, 120); await P.ev('loadLists()');
    ok(stayOf(P, a).textContent === 'อยู่มาแล้ว 1 ชม. 59 นาที' && stayOf(P, a).className === 'tag', stayOf(P, a).outerHTML);
    ok(stayOf(P, b).textContent === 'อยู่มาแล้ว 2 ชม.' && stayOf(P, b).className === 'tag late', stayOf(P, b).outerHTML); }],
  ['side_stay_moves', 'ฝั่งขวา: เปิดหน้าทิ้งไว้ เวลาที่อยู่ต้องเดินเอง และปุ่มที่เลือกอยู่ไม่หลุด',
   [["setInterval(drawStay, 15000);", ""]], async P => {
    const a = await noCard(P, 3, 119); await P.ev('loadLists()'); const el = stayOf(P, a), b = rowOf(P, a).querySelector('[data-case]'); b.focus(); moveClock(P, 6);
    await P.until(() => el.textContent === 'อยู่มาแล้ว 2 ชม. 5 นาที', 'เวลาไม่เดิน', 17000); ok(el.className === 'tag late' && P.f.contentDocument.activeElement === b, el.outerHTML); }],
  ['side_wrong_clock', 'นาฬิกาเครื่องช้าไป 30 นาที: เวลาในรายการกับจอจำหน่ายต้องนับจากเวลาระบบ และเป็นเลขเดียวกัน',
   [["Date.now() + clockSkew - new Date(t)", "Date.now() - new Date(t)"]], async P => {
    const p = await patient(3, 130); moveClock(P, -30); await P.ev('loadLists()'); ok(stayOf(P, p.enc).textContent === 'อยู่มาแล้ว 2 ชม. 10 นาที', stayOf(P, p.enc).textContent);
    await openBind(P, p); P.btn('จำหน่ายออกเลย'); ok(!P.$('delayBox').hidden && P.$('delayMins').textContent === '130', 'จอจำหน่ายนับได้ ' + P.$('delayMins').textContent); }],
  ['side_recent_three', 'คัดกรองล่าสุด: แสดง 3 ราย รายที่เพิ่งบันทึกอยู่บนสุด',
   [["r.recent.slice(0, RECENT_ROWS).map(", "r.recent.map("]], async P => {
    let last; for (let i = 0; i < 4; i++) last = await patient(); await P.ev('loadLists()'); const rows = [...P.$('recent').querySelectorAll('.item')];
    ok(rows.length === 3 && rows[0].textContent.includes('UI-' + last.uid), rows.length + ' แถว'); }],
  ['side_duplicates_folded', 'เคสซ้ำที่ตัดออก 20 ราย: อยู่ล่างสุดและยุบไว้ กดแล้วกาง รายการโหลดใหม่ต้องไม่หุบเอง',
   [[`<details id="dupBox" class="panel" hidden>`, `<details id="dupBox" class="panel" hidden open>`]], async P => {
    const w = P.f.contentWindow, real = w.fetch, box = P.$('dupBox'); w.fetch = async (u, o) => { const r = await real.call(w, u, o); if (u !== '/api/triage/open-cases') return r;
      return new w.Response(JSON.stringify({...await r.json(), duplicates:Array.from({length:20}, (_, i) => ({encounter_id:'x' + i, esi:3, label:'T-' + i, duplicate_of_label:'UI-' + i, marked_at:new Date().toISOString()}))})); };
    await P.ev('loadLists()'); ok(!box.hidden && !P.$('dupes').checkVisibility() && box.offsetHeight < 80, 'กินที่ ' + box.offsetHeight + ' px'); ok(P.$('dupCount').textContent === '20 ราย', P.$('dupCount').textContent);
    ok(box === box.parentElement.lastElementChild, 'ไม่ได้อยู่ล่างสุด'); box.querySelector('summary').click(); await P.ev('loadLists()'); ok(P.$('dupes').checkVisibility() && P.$('dupes').children.length === 20, 'หุบเอง'); }],
  ['twin_card_first', 'เพิ่งมี T- ที่ ESI เท่ากัน แตะบัตรว่างแล้วกด ESI: ต้องถามก่อน แล้วเชื่อมกับรายเดิมได้โดยไม่เกิดรายใหม่',
   [["  if (!found.length) return false;", "  return false;"]], async P => {
    const enc = await noCard(P, 3), u = await card(); await P.tap(u); await P.until(() => P.mode() === 'card', 'no card'); P.esi(3); await sleep(500);
    ok(P.mode() === 'twin' && P.title().startsWith('ยังไม่บันทึก') && await seen(u) === 'free', P.mode() + ' ' + P.title());
    P.btn('คนเดียวกัน'); await P.until(() => P.mode() === 'done', 'not linked'); ok(await cardOf(enc) === 'UI-' + u && await seen(u) === '3', await cardOf(enc)); }],
  ['twin_esi_first', 'เลือก ESI ก่อนแล้วแตะบัตรว่าง: ถามเหมือนกัน และเลือก «คนละคน» แล้วเป็นรายใหม่จริง',
   [["    if (!asked && askTwin()) return;", ""]], async P => {
    const enc = await noCard(P, 3), u = await card(); P.esi(3); await P.tap(u); await sleep(500); ok(P.mode() === 'twin' && await seen(u) === 'free', P.mode() + ' ' + P.title());
    P.btn('คนละคน'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await seen(u) === '3' && !await cardOf(enc), 'wrong case'); }],
  ['twin_other_esi', 'T- ที่ ESI ต่างกัน: ไม่ถาม บันทึกได้เลย',
   [["x.temp_code && x.esi === esi &&", "x.temp_code &&"]], async P => {
    await noCard(P, 2); const u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'done', 'asked for nothing'); ok(await seen(u) === '3', await seen(u)); }],
  ['twin_old', 'T- ที่บันทึกเกิน 10 นาทีแล้ว: ไม่ถาม',
   [["const TWIN_MS = 10 * 60000;", "const TWIN_MS = 1e12;"]], async P => {
    await noCard(P, 3); P.ev(AGED);
    const u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'done', 'asked for nothing'); ok(await seen(u) === '3', await seen(u)); }],
  ['twin_wrong_clock', 'นาฬิกาเครื่องช้าไป 11 นาที: ต้องเทียบกับเวลาระบบ ไม่ถามเรื่องเคสที่เกิน 10 นาทีแล้ว',
   [["Math.abs(Date.now() + clockSkew - new Date(x.triaged_at))", "Math.abs(Date.now() - new Date(x.triaged_at))"]], async P => {
    await noCard(P, 3); P.ev(AGED); P.ev('(() => { const real = Date.now.bind(Date), off = 11 * 60000; Date.now = () => real() - off; clockSkew += off; })()');
    const u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'done', 'asked for nothing'); ok(await seen(u) === '3', await seen(u)); }],
  ['twin_esi1_not_held', 'ESI 1 ต้องบันทึกทันที แล้วค่อยบอกว่าอาจซ้ำ',
   [[" || S.esi === 1) return false;", ") return false;"]], async P => {
    await noCard(P, 1); const u = await card(); P.esi(1); await P.tap(u); await P.until(() => P.mode() === 'done', 'ESI 1 ถูกหยุดไว้'); ok(await seen(u) === '1', await seen(u));
    ok(P.$('detail').textContent.includes('เคสซ้ำ'), P.$('detail').textContent); }],
  ['twin_enter', 'จอถามเคสซ้ำ: Enter ต้องไม่เลือกแทนคน',
   null, async P => {
    const enc = await noCard(P, 3), u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'twin', 'no question'); await sleep(200);
    ok(!P.$('actions').contains(P.f.contentDocument.activeElement), 'ปุ่มรอรับ Enter อยู่'); P.key('Enter'); await sleep(400); ok(P.mode() === 'twin' && await seen(u) === 'free' && !await cardOf(enc), P.mode()); }],
  ['twin_leave_page', 'จอถามเคสซ้ำค้างอยู่แล้วสลับหน้า: ต้องล้าง ไม่ไปลงบัตรคนถัดไป',
   [["['armed','link','switch','twin'].includes(S.mode) || (S.mode === 'confirm' && S.ack)))", "['armed','link','switch'].includes(S.mode) || (S.mode === 'confirm' && S.ack)))"]], async P => {
    await noCard(P, 3); const u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'twin', 'no question');
    Object.defineProperty(P.f.contentDocument, 'hidden', {value:true, configurable:true}); P.f.contentDocument.dispatchEvent(new Event('visibilitychange')); delete P.f.contentDocument.hidden;
    ok(P.mode() === 'idle', 'ยังค้างที่ ' + P.mode()); }],
  ['twin_then_colour', 'ตอบว่าคนละคน บัตรผิดสี แล้วแตะบัตรถูกสี: ต้องไม่ถามซ้ำ',
   [["if (!asked && askTwin()) return;", "if (askTwin()) return;"]], async P => {
    await noCard(P, 3); const red = await card(1), yellow = await card(3); P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'twin', 'no question');
    P.btn('คนละคน'); await P.until(() => P.mode() === 'confirm', 'no colour warning'); await P.tap(yellow); await P.until(() => P.mode() === 'done', 'asked again');
    ok(await seen(yellow) === '3' && await seen(red) === 'free', await seen(yellow)); }],
  ['twin_link_colour', 'ตอบว่าคนเดียวกันแต่บัตรผิดสี: ยังต้องเตือนสีก่อนเชื่อม',
   null, async P => {
    const enc = await noCard(P, 3), red = await card(1); P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'twin', 'no question'); P.btn('คนเดียวกัน');
    await P.until(() => P.mode() === 'confirm', 'no colour warning'); ok(!await cardOf(enc), 'linked early'); }],
  ['twin_retriage', 'บัตรที่มีผู้ป่วยอยู่แล้ว: ไม่ถามเรื่องเคสซ้ำ ไปหน้ายืนยันตามเดิม',
   [["if (needsConfirm(S.card) || S.esi === 1) return false;", "if (S.esi === 1) return false;"]], async P => {
    await noCard(P, 4); const p = await patient(3); P.esi(4); await P.tap(p.uid); await P.until(() => P.mode() === 'confirm', 'no confirm'); }],
  ['nocard_asks', 'เครื่องอ่านพร้อมแล้วกดบันทึกโดยไม่ใช้บัตร: ต้องถามก่อน ยืนยันแล้วบันทึกรายเดียว เตียงที่พิมพ์ไว้ไม่หาย',
   [["  if (S.esi === 1 || (!readerOn() && !found.length)) return saveNoCard();", "  return saveNoCard();"]], async P => {
    await readerReady(P); P.esi(3); const bed = await pickBed(P, BEDS[0]); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(400);
    ok(P.mode() === 'armed' && P.title().startsWith('ยังไม่บันทึก') && P.$('status').className.includes('confirm') && await noCards() === 0, P.mode() + ' ' + P.title());
    P.key('Enter'); await sleep(800); ok(await noCards() === 0, 'Enter บันทึกแทนคน');
    P.btn('ยืนยัน'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await bedCount(bed) === 1 && await noCards() === 1, await noCards()); }],
  ['nocard_double_click', 'กดเบิ้ลที่บันทึกโดยไม่ใช้บัตร: ครั้งที่สองต้องไม่กลายเป็นการยืนยัน',
   [["  if (S.ask) return settled() && saveNoCard();", "  if (S.ask) return saveNoCard();"]], async P => {
    await readerReady(P); P.esi(4); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(150); P.btn('ยืนยัน'); await sleep(500); ok(P.mode() === 'armed' && await noCards() === 0, 'บันทึกจากการกดเบิ้ล'); }],
  ['nocard_twin', 'เพิ่งมี T- ที่ ESI เท่ากันแล้วกดบันทึกโดยไม่ใช้บัตรอีก: ถามแม้เครื่องอ่านไม่พร้อม เลือก «คนเดียวกัน» แล้วเปิดรายเดิม ไม่เกิดรายใหม่',
   [["const found = S.esi === 1 ? [] : twins(S.esi);", "const found = [];"]], async P => {
    const enc = await noCard(P, 3); P.esi(3); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(400); ok(P.title().includes('เป็นคนเดียวกับ') && await noCards() === 1, P.mode() + ' ' + P.title());
    await sleep(700); P.btn('คนเดียวกัน'); await P.until(() => P.mode() === 'card', 'not opened'); ok(P.ev('S.card.encounter.id') === enc && await noCards() === 1, await noCards()); }],
  ['nocard_twin_double_click', 'กดเบิ้ลตอนมี T- ใกล้กัน: ครั้งที่สองต้องไม่เปิดรายเดิมแทนคน',
   [["() => settled() && openCase(x.encounter_id)", "() => openCase(x.encounter_id)"]], async P => {
    await noCard(P, 3); P.esi(3); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(150); P.btn('คนเดียวกัน'); await sleep(500); ok(P.mode() === 'armed', P.mode()); }],
  ['nocard_other_person', 'เพิ่งมี T- ที่ ESI เท่ากันแต่เป็นคนละคน: กด «คนละคน» แล้วได้รายใหม่จริง',
   null, async P => {
    await noCard(P, 3); P.esi(3); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(1200); P.btn('คนละคน'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await noCards() === 2, await noCards()); }],
  ['nocard_esi1_not_held', 'ESI 1 ไม่ใช้บัตร: บันทึกทันทีเสมอ แม้เครื่องอ่านพร้อมและเพิ่งมี T- ที่ ESI 1',
   [["  if (S.esi === 1 || (!readerOn()", "  if ((!readerOn()"]], async P => {
    await noCard(P, 1); await readerReady(P); P.esi(1); P.btn('บันทึกทันที'); await P.until(() => P.mode() === 'done', 'ESI 1 ถูกหยุดไว้'); ok(await noCards() === 2, await noCards()); }],
  ['nocard_no_reader', 'เครื่องอ่านไม่พร้อมและไม่มีเคสใกล้กัน: บันทึกได้ในครั้งเดียว',
   [["(!readerOn() && !found.length)", "false"]], async P => {
    P.esi(3); P.btn('บันทึกโดยไม่ใช้บัตร'); await P.until(() => P.mode() === 'done', 'asked for nothing'); ok(await noCards() === 1, await noCards()); }],
  ['nocard_change_esi', 'จอถามอยู่แล้วเปลี่ยน ESI: ต้องถามใหม่ ไม่ใช้คำตอบของระดับเดิม',
   [["  else show({mode:'armed', esi:n,", "  else show({...S, mode:'armed', esi:n,"]], async P => {
    await readerReady(P); P.esi(3); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(1200); P.esi(4); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(400);
    ok(P.mode() === 'armed' && P.title().includes('ESI 4') && await noCards() === 0, P.mode() + ' ' + P.title()); }],
  ['nocard_tap_instead', 'จอถามอยู่แล้วแตะบัตร: บัตรใช้ไม่ได้ต้องบอก แตะบัตรว่างแล้วบันทึกลงบัตร ไม่เกิดรายไม่มีบัตร',
   [["      detail = (S.note ? S.note + '\\n' : '') + (readerOn()", "      detail = (readerOn()"]], async P => {
    const u = await card(), bad = newUid(); await readerReady(P); P.esi(3); P.btn('บันทึกโดยไม่ใช้บัตร'); await sleep(200);
    await P.tap(bad); await P.until(() => P.ev('!!S.note'), 'no answer'); ok(P.mode() === 'armed' && P.$('detail').textContent.includes(P.ev('S.note')), 'ไม่บอกว่าบัตรใช้ไม่ได้');
    await P.tap(u); await P.until(() => P.mode() === 'done', 'not saved'); ok(await seen(u) === '3' && await noCards() === 0, await seen(u)); }],
  ['armed_expires', 'เลือก ESI ค้างไว้เกินเวลา ต้องล้างเอง ไม่ไปลงบัตรคนถัดไป',
   [["showTime: S.mode === 'armed' && S.showTime}, 60);", "showTime: S.mode === 'armed' && S.showTime});"]], async P => {
    const u = await card(); P.esi(2); ok(P.mode() === 'armed', 'not armed'); P.ev('timerLeft = 1'); await sleep(2300);
    await P.tap(u); await sleep(400); ok(await seen(u) === 'free', 'ESI ที่ค้างไปลงบัตรคนถัดไป'); }],
  ['card_expires', 'แตะบัตรค้างไว้เกินเวลา ต้องกลับหน้าเริ่ม',
   [["  show({mode:'card', card:c}, 90);\n}", "  show({mode:'card', card:c});\n}"]], async P => {
    const u = await card(); await P.tap(u); await P.until(() => P.mode() === 'card', 'no card'); P.ev('timerLeft = 1'); await sleep(2300);
    P.esi(1); await sleep(400); ok(await seen(u) === 'free', 'ESI ลงบัตรที่ค้างบนจอ'); }],
  ['tap_while_saving', 'แตะบัตรใบอื่นระหว่างรอผลบันทึก ต้องไม่สลับผู้ป่วยบนจอ',
   [["if (S.mode === 'saving') return;              //", "//"]], async P => {
    const a = await card(), b = await card(); await P.tap(a); await P.until(() => P.mode() === 'card', 'no card');
    await fault({path:'/api/triage/record', mode:'delay', seconds:1.2, times:1}); P.esi(3); await sleep(200); await P.tap(b); await sleep(300);
    ok(P.mode() === 'saving', 'จอสลับไปบัตรอื่นทั้งที่ยังไม่รู้ผล'); await P.until(() => P.mode() === 'done', 'not saved'); }],
  ['tap_while_unconfirmed', 'รายการก่อนหน้ายังไม่ยืนยัน แตะบัตรใหม่ต้องไม่ลบปุ่มลองอีกครั้ง',
   [["if (S.mode === 'error' && S.retry) return;    //", "//"]], async P => {
    const a = await card(), b = await card(); await P.tap(a); await P.until(() => P.mode() === 'card', 'no card');
    await fault({path:'/api/triage/record', mode:'refuse', times:1}); P.esi(3); await P.until(() => P.mode() === 'error', 'no error');
    await P.tap(b); await sleep(300); P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await seen(a) === '3', await seen(a)); }],
  ['retry_same_key', 'เน็ตหลุดหลังบันทึกแล้วกดลองอีกครั้ง ต้องไม่เกิดผู้ป่วยรายที่สอง',
   [["() => save(path, body, ctx) : null;", "() => save(path, {...body, idempotency_key:newKey()}, ctx) : null;"]], async P => {
    P.esi(1); const bed = await pickBed(P, BEDS[0]); await fault({path:'/api/triage/record-no-card', mode:'drop_reply', times:1});
    P.btn('บันทึก'); await P.until(() => P.mode() === 'error', 'no error'); P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'not saved');
    ok(await bedCount(bed) === 1, 'patients=' + await bedCount(bed)); }],
  ['no_false_success', 'ระบบไม่ตอบ ต้องไม่ขึ้นว่าบันทึกแล้ว',
   [["catch { r = {ok:false, outcome:'NETWORK',", "catch { r = {ok:true, outcome:'RECORDED', esi:body.esi, card_label:'?', triaged_at:Date.now(), encounter:{},"]], async P => {
    const a = await card(); await P.tap(a); await P.until(() => P.mode() === 'card', 'no card'); await fault({path:'/api/triage/record', mode:'refuse', times:1});
    P.esi(3); await P.until(() => P.mode() !== 'saving', 'stuck'); ok(P.title().includes('ยังไม่ยืนยัน'), P.title()); }],
  ['reload_keeps_unconfirmed', 'ไฟดับหรือรีโหลดหลังฐานบันทึกแล้วแต่จอยังไม่รู้: เปิดใหม่ต้องเตือน และส่งซ้ำแล้วไม่ซ้ำราย',
   [["    remember({path, body, ctx, at:Date.now()});", ""]], async P => {
    P.esi(2); const bed = await pickBed(P, BEDS[1]); await fault({path:'/api/triage/record-no-card', mode:'delay', seconds:0.8, times:1});
    P.btn('บันทึก'); await sleep(150); await P.load(); await sleep(1200);
    ok(P.title().includes('ยังไม่ยืนยันก่อนหน้าจอปิด'), 'เปิดใหม่แล้วไม่เตือน: ' + P.title()); P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'not saved');
    ok(await bedCount(bed) === 1, 'patients=' + await bedCount(bed)); await P.load(); ok(P.mode() === 'idle', 'ยังเตือนทั้งที่ยืนยันแล้ว'); }],
  ['leave_page_clears', 'สลับไปหน้าอื่นแล้วกลับมา ESI ที่เลือกค้างต้องหาย',
   [["if (document.hidden && (['armed','link','switch','twin'].includes(S.mode) || (S.mode === 'confirm' && S.ack)))", "if (false)"]], async P => {
    const u = await card(); P.esi(2); Object.defineProperty(P.f.contentDocument, 'hidden', {value:true, configurable:true}); P.f.contentDocument.dispatchEvent(new Event('visibilitychange'));
    delete P.f.contentDocument.hidden; await P.tap(u); await sleep(400); ok(await seen(u) === 'free', 'ESI ค้างไปลงบัตรคนถัดไป'); }],
  ['confirm_on_screen', 'ประเมินซ้ำต้องเห็นค่าเดิมและกดยืนยันก่อน',
   [["const needsConfirm = c => c.encounter &&", "const needsConfirm = c => false && c.encounter &&"], ["needsConfirm(c) || clash(c, S.esi) ? confirmCard() : saveCard(false);\n  }", "needsConfirm(c) || clash(c, S.esi) ? confirmCard() : saveCard(true);\n  }"]], async P => {
    const u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'done', 'not saved'); await sleep(1100);
    P.esi(5); await P.tap(u); await sleep(500); ok(P.mode() === 'confirm' && P.title().includes('ESI 3') && await seen(u) === '3', P.title()); }],
  ['scanner_digits', 'สแกน HN ตอนเคอร์เซอร์ไม่อยู่ในช่อง: ตัวเลขต้องไม่กลายเป็น ESI',
   [["  if (burst) { if (e.key === 'Enter') e.preventDefault(); return; }\n", ""], ["  if (burst) clearTimeout(keyPick);\n", ""], ["const SCAN_GAP_MS = 120;", "const SCAN_GAP_MS = 0;"]], async P => {
    const u = await card(); await P.tap(u); await P.until(() => P.mode() === 'card', 'no card');
    for (const k of '000012345') { P.key(k); await sleep(8); } P.key('Enter'); await sleep(700); ok(await seen(u) === 'free', 'บันทึก ESI ' + await seen(u) + ' จากเลข HN');
    await sleep(200); P.key('3'); await P.until(() => P.mode() === 'done', 'ปุ่มเลขปกติใช้ไม่ได้'); ok(await seen(u) === '3', await seen(u)); }],
  ['scanner_enter', 'สแกน HN ระหว่างหน้ายืนยัน: Enter ท้ายรหัสต้องไม่ยืนยันแทนคน',
   [["  if (burst) { if (e.key === 'Enter') e.preventDefault(); return; }\n", ""]], async P => {
    const u = await card(); P.esi(3); await P.tap(u); await P.until(() => P.mode() === 'done', 'not saved'); await sleep(1100);
    P.esi(4); await P.tap(u); await P.until(() => P.mode() === 'confirm', 'no confirm');
    for (const k of '000067890') { P.key(k); await sleep(8); } P.key('Enter'); await sleep(500); ok(await seen(u) === '3', 'ESI ถูกเปลี่ยนเป็น ' + await seen(u)); }],
  ['double_click', 'กดเบิ้ลที่ปุ่ม ESI: ต้องไม่เลือกค้างไว้ให้ผู้ป่วยถัดไป',
   [["if (S.mode === 'done' && performance.now() - doneAt < 1000) return;", ""]], async P => {
    const a = await card(), b = await card(); await P.tap(a); await P.until(() => P.mode() === 'card', 'no card');
    P.esi(1); await P.until(() => P.mode() === 'done', 'not saved'); P.esi(1); await P.tap(b); await sleep(500);
    ok(await seen(b) === 'free', 'ผู้ป่วยถัดไปได้ ESI ' + await seen(b) + ' โดยไม่มีใครเลือก'); }],
  ['fields_cleared', 'เตียงที่เลือกของรายก่อนต้องไม่ติดไปรายถัดไป',
   [["if (!keep) { pickedBed = null;", "if (!keep) {"]], async P => {
    P.esi(1); await pickBed(P, BEDS[0]); P.btn('บันทึก'); await P.until(() => P.mode() === 'done', 'not saved'); await sleep(1100);
    P.esi(2); ok(pickedBeds(P) === '', 'เตียงเดิมค้าง ' + pickedBeds(P)); }],
  ['bed_saved', 'เลือกเตียงแล้วบันทึกโดยไม่ใช้บัตร: เตียงต้องอยู่ในรายการของเคสนั้น',
   [["bed_label:pickedBed,", "bed_label:null,"]], async P => {
    P.esi(1); await pickBed(P, BEDS[1]); P.btn('บันทึก'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await bedCount(BEDS[1]) === 1, await bedCount(BEDS[1])); ok(!P.$('detail').textContent.includes('ไม่ได้เก็บเตียง'), P.$('detail').textContent); }],
  ['bed_toggle', 'กดเตียงอื่นแล้วย้ายตาม กดซ้ำแล้วยกเลิก: บันทึกโดยไม่มีเตียง',
   [["pickedBed = pickedBed === name ? null : name;", "pickedBed = name;"]], async P => {
    P.esi(2); await pickBed(P, BEDS[0]); await pickBed(P, BEDS[1]); ok(pickedBeds(P) === BEDS[1], pickedBeds(P)); await pickBed(P, BEDS[1]); ok(pickedBeds(P) === '', pickedBeds(P));
    P.btn('บันทึก'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await bedCount(null) === 1 && await noCards() === 1, await noCards()); }],
  ['bed_no_typing', 'เลือก ESI แล้วรอบัตร: ต้องไม่มีช่องให้พิมพ์อะไรเลย ชื่อหรือ HN จึงเข้ามาไม่ได้',
   null, async P => {
    P.esi(3); await P.until(() => bedBtn(P, BEDS[0]), 'no beds'); const typed = [...P.$('status').querySelectorAll('input,textarea')].filter(x => x.offsetParent); ok(!typed.length, 'มีช่องพิมพ์ ' + typed.map(x => x.id)); }],
  ['bed_not_set', 'รพ. ยังไม่ตั้งรายชื่อเตียง: ต้องไม่มีหัวข้อเตียงเปล่าๆ บนจอ และบันทึกได้ตามปกติ',
   [["S.mode !== 'armed' || !beds.length;", "S.mode !== 'armed';"]], async P => {
    await P.until(() => P.ev('beds.length'), 'no beds'); await fakeHealth(P, {ok:true, bridge:null, er_beds:[]}); P.esi(3); ok(P.$('bedField').hidden, 'ยังแสดงหัวข้อเตียง');
    P.btn('บันทึก'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await noCards() === 1, await noCards()); }],
  ['bed_long_list', 'รายชื่อเตียงยาวสุด 40 ชื่อบนจอมือถือ: ปุ่มบันทึกทันทีของ ESI 1 ต้องอยู่ในจอโดยไม่ต้องเลื่อน',
   [["position:sticky; bottom:0; margin-top:4px;", "margin-top:4px;"]], async P => {
    P.f.style = 'width:390px;height:760px'; await P.until(() => P.ev('beds.length'), 'no beds'); await fakeHealth(P, {ok:true, bridge:null, er_beds:Array.from({length:40}, (_, i) => 'ห้องสมมติ ' + (i + 1))}); P.esi(1); await sleep(100);
    const r = P.$('actions').firstElementChild.getBoundingClientRect(), d = P.f.contentDocument, top = d.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    ok(r.top >= 0 && r.bottom <= P.f.clientHeight && top?.textContent.includes('บันทึกทันที'), 'ปุ่มอยู่ที่ ' + Math.round(r.top) + '-' + Math.round(r.bottom) + ' ของจอสูง ' + P.f.clientHeight); }],
  ['bed_list_changed', 'รายชื่อเปลี่ยนระหว่างที่เลือกค้างไว้: เตียงที่ไม่มีแล้วต้องหลุดจากการเลือก',
   [["  if (!beds.includes(pickedBed)) pickedBed = null;\n", ""]], async P => {
    P.esi(3); await pickBed(P, BEDS[0]); await fakeHealth(P, {ok:true, bridge:null, er_beds:[BEDS[1]]}); ok(P.ev('pickedBed') === null && !bedBtn(P, BEDS[0]), 'ยังเลือก ' + P.ev('pickedBed')); }],
  ['bed_health_lost', 'ตรวจสถานะระบบไม่ได้ชั่วคราว: ปุ่มเตียงและเตียงที่เลือกไว้ต้องไม่หาย',
   [["if (h.er_beds) setBeds(h.er_beds);", "setBeds(h.er_beds || []);"]], async P => {
    P.esi(3); await pickBed(P, BEDS[0]); await fakeHealth(P, {ok:false, db:false}); ok(pickedBeds(P) === BEDS[0], 'เตียงหาย'); }],
  ['bed_refused_is_told', 'ชื่อที่ไม่อยู่ในรายการ (หน้าที่เปิดค้างไว้): ESI 1 ต้องบันทึกได้ ไม่เก็บชื่อนั้น และจอต้องบอก',
   [["  if (r.bed_ignored) D[1] +=", "  if (false) D[1] +="]], async P => {
    P.esi(1); await P.until(() => bedBtn(P, BEDS[0]), 'no beds'); P.ev("pickedBed = 'นายสมมติ 000012345'"); P.btn('บันทึก'); await P.until(() => P.mode() === 'done', 'not saved');
    ok(await noCards() === 1 && await bedCount(null) === 1, 'เก็บชื่อที่ไม่อยู่ในรายการ'); ok(P.$('detail').textContent.includes('ไม่ได้เก็บเตียง'), 'ไม่บอกว่าไม่ได้เก็บเตียง'); }],
  ['colour_no_auto_save', 'แตะบัตรแดง: ต้องถามก่อน ไม่บันทึกเอง กดยืนยันครั้งเดียวแล้วบันทึก',
   [["  show({mode:'card', card:c}, 90);\n}", "  show({mode:'card', card:c}, 90); if (c.card_level) pick(c.card_level);\n}"]], async P => {
    const u = await card(1); await P.tap(u); await P.until(() => P.mode() !== 'idle', 'no card'); await sleep(400);
    ok(P.title() === 'บัตรแดง ESI 1 ยืนยันไหม' && await seen(u) === 'free', P.title() + ' ' + await seen(u));
    P.btn('ยืนยัน ESI 1'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await seen(u) === '1', await seen(u)); }],
  ['colour_warns', 'บัตรแดงแต่กด ESI 3: ต้องเตือนก่อนบันทึก แล้วแตะบัตรเหลืองแทนได้',
   [["    S.ack = clash(S.kind === 'switch' ? S.newCard : S.card, esi);", "    S.ack = null;"]], async P => {
    const red = await card(1), yellow = await card(3); await P.tap(red); await P.until(() => P.mode() === 'card', 'no card'); P.esi(3); await sleep(400);
    ok(P.title() === 'บัตรแดงไม่ตรงกับ ESI 3' && await seen(red) === 'free', P.title());
    await P.tap(yellow); await P.until(() => P.mode() === 'done', 'not saved'); ok(await seen(red) === 'free' && await seen(yellow) === '3', await seen(yellow)); }],
  ['colour_use_anyway', 'เลือก ESI 3 ก่อนแล้วแตะบัตรแดง: เตือน กดใช้บัตรแดงจึงบันทึก',
   [["card_level_ack = S.ack || null;", "card_level_ack = null;"]], async P => {
    const red = await card(1); P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'confirm', 'no warning'); ok(await seen(red) === 'free', 'saved early');
    P.btn('ใช้บัตรแดง'); await P.until(() => P.mode() === 'done', 'not saved'); ok(await seen(red) === '3', await seen(red)); }],
  ['colour_enter', 'จอเตือนสีไม่ตรง: กด Enter ต้องไม่ยืนยันแทน',
   [["    if (S.ack) return; ", "    "]], async P => {
    const red = await card(1); P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'confirm', 'no warning'); await sleep(200);
    P.key('Enter'); await sleep(500); ok(await seen(red) === 'free', 'Enter บันทึก ESI ' + await seen(red)); }],
  ['colour_leave_page', 'จอเตือนสีค้างอยู่แล้วสลับหน้า: ต้องล้าง ไม่ไปลงบัตรคนถัดไป',
   [[" || (S.mode === 'confirm' && S.ack)))", "))"]], async P => {
    const red = await card(1), next = await card(3); P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'confirm', 'no warning');
    Object.defineProperty(P.f.contentDocument, 'hidden', {value:true, configurable:true}); P.f.contentDocument.dispatchEvent(new Event('visibilitychange')); delete P.f.contentDocument.hidden;
    await P.tap(next); await sleep(400); ok(await seen(next) === 'free', 'ESI ค้างไปลงบัตรคนถัดไป'); }],
  ['colour_other_patient', 'จอเตือนสีค้างอยู่แล้วแตะบัตรที่มีผู้ป่วยอยู่: ต้องไม่บันทึกให้รายนั้น',
   [["(swapWait() && !c.encounter)", "swapWait()"], ["const needsConfirm = c => c.encounter &&", "const needsConfirm = c => false && c.encounter &&"]], async P => {
    const red = await card(1), other = await card(3); await api('/api/triage/record', {workstation_id:P.ws, card_uid:other, esi:3, idempotency_key:'ui-other-' + other});
    P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'confirm', 'no warning'); await P.tap(other); await sleep(500);
    ok(P.mode() === 'card' && await seen(other) === '3', P.mode() + ' ' + P.title()); }],
  ['colour_retriage_switch', 'ESI เปลี่ยนจาก 1 เป็น 3: บันทึกแล้วต่อด้วยเปลี่ยนเป็นบัตรเหลือง',
   [["ctx.thenSwitch ? switchAfter(r) : success(r)", "success(r)"]], async P => {
    const red = await card(1), yellow = await card(3); await P.tap(red); await P.until(() => P.mode() === 'card', 'no card'); P.btn('ยืนยัน ESI 1'); await P.until(() => P.mode() === 'done', 'not saved');
    await sleep(1100); P.esi(3); await P.tap(red); await P.until(() => P.mode() === 'confirm', 'no warning'); ok(P.title() === 'บัตรแดงไม่ตรงกับ ESI 3', P.title());
    P.btn('เปลี่ยนเป็นบัตรเหลือง'); await P.until(() => P.mode() === 'switch', 'no switch'); await P.tap(yellow); await P.until(() => P.mode() === 'confirm', 'no confirm');
    P.btn('ยืนยันเปลี่ยนบัตร'); await P.until(() => P.mode() === 'done', 'not switched'); ok(await seen(red) === 'free' && await seen(yellow) === '1,3', await seen(red) + ' ' + await seen(yellow)); }],
  ['colour_link', 'เชื่อมบัตรผิดสีกับเคสไม่มีบัตร: เตือนก่อน แตะใบถูกสีแทนได้',
   [["if (S.mode === 'link' || (S.mode === 'confirm' && S.item && S.ack)) {", "if (S.mode === 'link') {"]], async P => {
    const red = await card(1), yellow = await card(3);
    const r = await api('/api/triage/record-no-card', {workstation_id:P.ws, esi:3, idempotency_key:'ui-nocard-' + red}); ok(r.ok, r.message);
    await P.until(() => P.f.contentDocument.querySelector(`[data-link="${r.encounter_id}"]`), 'not listed'); P.f.contentDocument.querySelector(`[data-link="${r.encounter_id}"]`).click();
    await P.tap(red); await P.until(() => P.mode() === 'confirm', 'no warning'); ok(P.title() === 'บัตรแดงไม่ตรงกับ ESI 3' && await seen(red) === 'free', P.title());
    await P.tap(yellow); await P.until(() => P.mode() === 'done', 'not linked'); ok(await seen(yellow) === '3' && await seen(red) === 'free', await seen(yellow)); }],
  ['undo_twice', 'จำหน่าย ยกเลิก จำหน่ายอีก ยกเลิกอีก: ครั้งที่สองต้องเปิดเคสได้จริง',
   [["key: 'er-undo-' + newKey()}", "key: 'er-undo-' + r.encounter_id}"]], async P => {
    const p = await patient(3);
    for (let i = 1; i <= 2; i++) {
      await openBind(P, p); P.ev("submitDepart(S.card, 'discharge', null, null)"); await P.until(() => P.mode() === 'done', 'not departed'); ok(await seen(p.uid) === 'free', 'card not returned');
      P.btn('ยกเลิกการจำหน่าย'); await P.until(() => P.mode() !== 'saving' && !P.title().startsWith('ออกจาก'), 'no answer');
      ok(P.title().startsWith('ยกเลิกการจำหน่ายแล้ว') && await seen(p.uid) === '3', 'ครั้งที่ ' + i + ': ' + P.title() + ' ' + await seen(p.uid)); } }],
  ['undo_lost_reply', 'ยกเลิกจำหน่ายแล้วเน็ตหลุด: ต้องบอกว่ายังไม่ยืนยัน และกดลองอีกครั้งได้ผลเดิม',
   [["retry: UNSURE.includes(r.outcome) ? () => undoDepart(info) : null", "retry: null"]], async P => {
    const p = await patient(3); await openBind(P, p); P.ev("submitDepart(S.card, 'discharge', null, null)"); await P.until(() => P.mode() === 'done', 'not departed');
    await fault({path:'/api/triage/undo-depart', mode:'drop_reply', times:1}); P.btn('ยกเลิกการจำหน่าย'); await P.until(() => P.mode() === 'error', 'no error');
    ok(P.title().includes('ยังไม่ยืนยัน'), P.title()); P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'retry failed'); ok(await seen(p.uid) === '3', await seen(p.uid)); }],
  ['stale_same_esi', 'ESI 3 เปลี่ยนเป็น 2 แล้วกลับเป็น 3 ระหว่างจอค้าง: จอเก่าต้องบันทึกทับไม่ได้',
   [["expected_revision: e?.revision ?? null, card_level_ack,", "card_level_ack,"]], async P => {
    const p = await patient(3); P.esi(1); await P.tap(p.uid); await P.until(() => P.mode() === 'confirm', 'no confirm');
    for (const [esi, old] of [[2, 3], [3, 2]]) { const r = await api('/api/triage/record', {workstation_id:'WS-UI-LOOK', card_uid:p.uid, esi, confirmed:true, expected_encounter_id:p.enc, expected_acuity:'ESI-' + old, idempotency_key:'ui-aba-' + esi + p.uid}); ok(r.ok, r.message); }
    P.ev('saveCard(true)'); await P.until(() => P.mode() !== 'saving', 'stuck'); ok(await seen(p.uid) === '3,2,3' && P.mode() !== 'done', await seen(p.uid) + ' ' + P.title()); }],
  ['late_open_case', 'กดจัดการเคสหนึ่งแล้วแตะบัตรอีกใบก่อนโหลดเสร็จ: จอต้องอยู่ที่บัตรที่แตะ',
   [["  if (S !== at) return; // ระหว่าง", "  // ระหว่าง"]], async P => {
    const a = await patient(2), b = await patient(4); await fault({path:'/api/triage/case', mode:'delay', seconds:0.8, times:1});
    P.ev(`openCase('${a.enc}', null)`); await openBind(P, b); await sleep(1100); ok(P.ev('S.card.encounter.id') === b.enc, 'จอเปลี่ยนไปเป็นอีกเคส'); }],
  ['late_lookup', 'ค้น HN ให้บัตรแรกแล้วแตะบัตรใหม่: ผลที่มาช้าต้องไม่ไปอยู่กับบัตรใหม่',
   [["  if (S !== at || no !== inlineNo) return;\n", ""]], async P => {
    const a = await patient(), b = await patient(); await openBind(P, a); typeIn(P, 'bindHn', HN); await fault({path:'/api/lookup', mode:'delay', seconds:0.8, times:1});
    P.$('btnBindLookup').click(); await openBind(P, b); await sleep(1100); ok(!P.ev('bindState.hn') && !P.$('bindVisits').textContent && P.$('bindVerify').hidden, 'ผลของ ' + P.ev('bindState.hn') + ' ไปอยู่กับบัตรใหม่'); }],
  ['bad_hn_in_thai', 'พิมพ์ HN ผิดรูปแบบ: ต้องบอกเป็นภาษาไทย ไม่ใช่รหัสของระบบ',
   [["${esc(r.message || (r.error === 'invalid_hn' ?", "${esc(r.error || (r.error === 'invalid_hn' ?"]], async P => {
    const a = await patient(); await openBind(P, a); typeIn(P, 'bindHn', 'abc'); P.$('btnBindLookup').click();
    await P.until(() => P.$('bindMsg').querySelector('.err'), 'no answer'); ok(P.$('bindMsg').textContent === 'รูปแบบ HN ไม่ถูกต้อง' && P.$('bindVerify').hidden, P.$('bindMsg').textContent); }],
  ['edit_hn_clears', 'ค้น HN แล้วแก้เลข: ผลเดิมและเครื่องหมายยืนยันต้องหาย',
   [["$('bindHn').addEventListener('input', clearInlineLookup);", ""]], async P => {
    const a = await patient(); await openBind(P, a); await findHn(P, HN); P.$('bindChk').checked = true; typeIn(P, 'bindHn', HN2);
    P.$('btnBindPending').click(); await sleep(400); ok(await regStatus(a) === 'temporary', 'บันทึก HN เดิมทั้งที่ช่องเป็นเลขใหม่'); }],
  ['bind_tap_while_saving', 'แตะบัตรใหม่ระหว่างรอผลผูก HN: ผลต้องไม่ไปทับจอของบัตรใหม่',
   [["  show({mode:'saving', keepFields:true});       // แตะ", "  // แตะ"]], async P => {
    const a = await patient(), b = await patient(); await openBind(P, a); await findHn(P, HN); P.$('bindChk').checked = true;
    await fault({path:'/api/triage/bind', mode:'delay', seconds:0.8, times:1}); P.$('btnBindPending').click(); await sleep(150); await P.tap(b.uid); await sleep(250);
    ok(P.mode() === 'saving', 'จอสลับไปบัตรอื่นทั้งที่ยังไม่รู้ผล'); await P.until(() => P.mode() === 'done', 'not saved');
    ok(P.title().includes('UI-' + a.uid) && await regStatus(a) === 'pending_vn' && await regStatus(b) === 'temporary', P.title()); }],
  ['bind_lost_reply', 'ผูก HN แล้วเน็ตหลุด: ไม่ขึ้นว่าสำเร็จหรือไม่สำเร็จ และลองอีกครั้งได้ผลเดิม',
   [["  } else if (UNSURE.includes(r.outcome)) {\n    show({mode:'error', title:`ยังไม่ยืนยันการผูก", "  } else if (false) {\n    show({mode:'error', title:`ยังไม่ยืนยันการผูก"]], async P => {
    const a = await patient(); await openBind(P, a); await findHn(P, HN); P.$('bindChk').checked = true; await fault({path:'/api/triage/bind', mode:'drop_reply', times:1});
    P.$('btnBindPending').click(); await P.until(() => P.mode() !== 'saving' && P.mode() !== 'card', 'no error'); ok(P.title().includes('ยังไม่ยืนยัน'), P.title());
    P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'retry failed'); ok(await regStatus(a) === 'pending_vn', await regStatus(a)); }],
  ['bind_card_reused', 'บัตรถูกใช้กับผู้ป่วยรายใหม่ระหว่างจอค้าง: HN ต้องไม่ไปลงรายใหม่',
   [["    expected_encounter_id: S.card.encounter.id,\n    hn,", "    hn,"]], async P => {
    const a = await patient(); await openBind(P, a); await findHn(P, HN); P.$('bindChk').checked = true;
    let r = await api('/api/triage/depart', {workstation_id:'WS-UI-LOOK', card_uid:a.uid, expected_encounter_id:a.enc, disposition:'discharge', idempotency_key:'ui-dep-' + a.uid}); ok(r.ok, r.message);
    r = await api('/api/triage/record', {workstation_id:'WS-UI-LOOK', card_uid:a.uid, esi:4, idempotency_key:'ui-new-' + a.uid}); ok(r.ok, r.message);
    P.$('btnBindPending').click(); await P.until(() => !['saving','card'].includes(P.mode()), 'no answer'); ok(await regStatus({enc:r.encounter_id}) === 'temporary', 'HN ไปลงผู้ป่วยรายใหม่'); }],
  ['depart_lwbs_dead', 'ปุ่มกลับก่อนตรวจและเสียชีวิต: กดแล้วยังไม่บันทึกจนกว่าจะยืนยัน แล้วบันทึกตรงประเภท',
   [["    disposition: disp,", "    disposition: 'opd',"]], async P => {
    for (const [disp, name] of [['lwbs', 'กลับก่อนตรวจ'], ['dead', 'เสียชีวิต']]) {
      const a = await patient(); await openBind(P, a); P.ev("show({...S, showDepart:true}, 90)");
      P.f.contentDocument.querySelector(`[data-disp="${disp}"]`).click(); await sleep(200);
      ok(P.mode() === 'card' && !P.$('departConfirm').hidden && P.$('departConfirmText').textContent.includes(name), 'no confirm ' + disp);
      ok((await P.mine()).find(x => x.encounter_id === a.enc)?.status === 'open', 'บันทึกก่อนยืนยัน');
      P.$('btnDepartYes').click(); await P.until(() => P.mode() === 'done', 'not saved');
      ok((await P.mine()).find(x => x.encounter_id === a.enc)?.disposition === disp, 'ประเภทไม่ตรง ' + disp); P.ev("show({mode:'idle'})"); } }],
  ['dead_enter_safe', 'เสียชีวิต: ปุ่มที่รอรับ Enter ต้องเป็น «ยกเลิก» ไม่ใช่ «ยืนยัน»',
   [["$(disp === 'dead' ? 'btnDepartNo' : 'btnDepartYes').focus();", "$('btnDepartYes').focus();"]], async P => {
    const a = await patient(); await openBind(P, a); P.ev("show({...S, showDepart:true}, 90)"); await sleep(50);
    P.f.contentDocument.querySelector('[data-disp="dead"]').click(); ok(P.f.contentDocument.activeElement.id === 'btnDepartNo', P.f.contentDocument.activeElement.id); }],
  ['late_other_detail', 'อยู่เกิน 2 ชม. เลือก «อื่นๆ» แล้วไม่พิมพ์รายละเอียด: ต้องยังไม่ถึงขั้นยืนยัน และช่องพิมพ์พร้อมรับข้อความ',
   [["if (selectedDelay === 'other' && ", "if (false && "]], async P => {
    const a = await late(P); P.reason('other'); ok(P.f.contentDocument.activeElement.id === 'delayNote' && P.$('delayNote').placeholder.includes('จำเป็น'), P.$('delayNote').placeholder);
    for (const v of ['', ' . ']) { typeIn(P, 'delayNote', v); P.disp('discharge'); ok(P.$('departConfirm').hidden && P.$('delayErr').textContent.includes('อื่นๆ'), 'ไม่เตือน ' + v); }
    typeIn(P, 'delayNote', 'รอล่าม'); P.disp('discharge'); ok(!P.$('departConfirm').hidden && !P.$('delayErr').textContent, P.$('delayErr').textContent);
    P.$('btnDepartYes').click(); await P.until(() => P.mode() === 'done', 'not saved'); ok((await P.mine()).find(x => x.encounter_id === a.enc)?.status === 'closed', 'ไม่บันทึก'); }],
  ['late_note_number', 'รายละเอียดมีเลข HN หรือเบอร์โทร: เตือนก่อนส่ง',
   [["if (/[0-9๐-๙]{5}/.test(note))", "if (false)"]], async P => {
    await late(P); P.reason('wait_bed'); typeIn(P, 'delayNote', 'HN 000012345'); P.disp('admit'); ok(P.$('departConfirm').hidden && P.$('delayErr').textContent.includes('HN'), 'ไม่เตือน'); }],
  ['late_changed_after_confirm', 'เปลี่ยนเป็น «อื่นๆ» หลังกล่องยืนยันขึ้นแล้ว: กดยืนยันต้องยังไม่ส่ง',
   [["const wrong = !$('delayBox').hidden && delayProblem();", "const wrong = '';"]], async P => {
    await late(P); P.reason('forgot_depart'); P.disp('discharge'); ok(!P.$('departConfirm').hidden, 'ลืมกดจำหน่าย ต้องไม่ถามรายละเอียด');
    P.reason('other'); P.$('btnDepartYes').click(); ok(P.mode() === 'card' && P.$('delayErr').textContent.includes('อื่นๆ'), P.mode() + ' ' + P.$('delayErr').textContent); }],
  ['late_server_refusal', 'เครื่องแม่ข่ายขอรายละเอียด: กลับมาที่เคสเดิม สาเหตุที่เลือกและข้อความที่พิมพ์ยังอยู่',
   [["['DELAY_REASON_REQUIRED', 'DELAY_NOTE_REQUIRED', 'DELAY_NOTE_NUMBER'].includes(r.outcome)", "r.outcome === 'DELAY_REASON_REQUIRED'"]], async P => {
    await late(P); P.reason('other'); typeIn(P, 'delayNote', '-'); await P.ev("submitDepart(S.card, 'discharge', 'other', '-', null, null)");
    ok(P.mode() === 'card' && !P.$('delayBox').hidden && P.$('delayErr').textContent.includes('อื่นๆ') && P.$('delayNote').value === '-' && P.ev('selectedDelay') === 'other', P.mode() + ' ' + P.$('delayErr').textContent); }],
  ['late_next_patient', 'ผู้ป่วยรายถัดไป: สาเหตุและรายละเอียดของรายก่อนต้องไม่ค้าง',
   [["  pickDelay(null);\n", ""]], async P => {
    await late(P); P.reason('other'); typeIn(P, 'delayNote', 'รอล่าม'); await late(P);
    ok(!P.ev('selectedDelay') && !P.f.contentDocument.querySelector('#delayChips .sel') && !P.$('delayNote').value && P.$('delayNote').placeholder.includes('ไม่บังคับ'), 'ค้าง ' + P.ev('selectedDelay')); }],
  ['owner_warning', 'หน้าห้องบัตรชื่อจุดเดียวกันรับบัตรอยู่: หน้าคัดกรองต้องเตือน คลิกแล้วกลับมารับเอง',
   [["$('tapOwnerWarn').hidden = !r.owner || r.mine;", "$('tapOwnerWarn').hidden = true;"]], async P => {
    const g = document.createElement('iframe'); document.getElementById('f').append(g); g.src = '/?ws=' + P.ws; await new Promise(r => { g.onload = r; }); await sleep(400); g.contentWindow.dispatchEvent(new Event('focus')); await sleep(300);
    P.ev('dispatchEvent(new Event("visibilitychange"))'); await P.until(() => !P.$('tapOwnerWarn').hidden, 'ไม่เตือน', 6000); ok(P.$('tapOwnerWarn').textContent.includes('ห้องบัตร'), P.$('tapOwnerWarn').textContent);
    P.f.contentWindow.dispatchEvent(new Event('pointerdown')); await P.until(() => P.$('tapOwnerWarn').hidden, 'คลิกแล้วยังไม่ได้รับบัตรคืน'); }],
  ['reg_late_lookup', 'ห้องบัตร: ค้น HN ให้บัตรแรกแล้วแตะบัตรใหม่ ผลที่มาช้าต้องไม่ไปอยู่กับบัตรใหม่',
   [["  if (no !== lookupNo) return; //", "  //"]], async P => {
    const a = await patient(), b = await patient(); await regTap(P, a); typeIn(P, 'hn', HN); await fault({path:'/api/lookup', mode:'delay', seconds:0.8, times:1});
    P.ev('lookup()'); await regTap(P, b); await sleep(1100); ok(!P.ev('currentHn') && !P.$('visits').textContent, 'ผลของ ' + P.ev('currentHn') + ' ไปอยู่กับบัตรใหม่'); }, '/'],
  ['reg_edit_hn_clears', 'ห้องบัตร: ค้น HN แล้วแก้เลข ผลเดิมต้องหาย',
   [["if (currentHn || lookupNo) clearLookup(); });", "});"]], async P => {
    const a = await patient(); await regTap(P, a); typeIn(P, 'hn', HN); await P.ev('lookup()'); P.$('chk').checked = true; typeIn(P, 'hn', HN2);
    await P.ev('doBind(true)'); ok(await regStatus(a) === 'temporary', 'บันทึก HN เดิมทั้งที่ช่องเป็นเลขใหม่'); }, '/'],
  ['reg_needs_tick', 'ห้องบัตร: ยังไม่ติ๊กยืนยันตัวตน ต้องไม่บันทึก HN',
   [["  if (!document.getElementById('chk').checked) {", "  if (false) {"]], async P => {
    const a = await patient(); await regTap(P, a); typeIn(P, 'hn', HN); await P.ev('lookup()'); await P.ev('doBind(true)'); ok(await regStatus(a) === 'temporary', 'saved without tick');
    P.$('chk').checked = true; await P.ev('doBind(true)'); ok(await regStatus(a) === 'pending_vn', 'not saved after tick'); }, '/'],
  ['reg_late_bind', 'ห้องบัตร: ผลผูกของบัตรแรกมาช้า ต้องบอกว่าเป็นของบัตรก่อนหน้า',
   [["const who = () => sess === at ? ''", "const who = () => true ? ''"]], async P => {
    const a = await patient(), b = await patient(); await regTap(P, a); typeIn(P, 'hn', HN); await P.ev('lookup()'); P.$('chk').checked = true;
    await fault({path:'/api/bind', mode:'delay', seconds:0.8, times:1}); const done = P.ev('doBind(true)'); await sleep(100); await regTap(P, b); await done;
    ok(P.$('result').textContent.includes('บัตรก่อนหน้า UI-' + a.uid) && await regStatus(b) === 'temporary', P.$('result').textContent); }, '/'],
  ['reg_bind_unconfirmed', 'ห้องบัตร: การเชื่อมต่อฐานข้อมูลขาดหลังผูกแล้ว ต้องไม่บอกว่าผูกไม่สำเร็จ และกดซ้ำได้ผลเดิม',
   [["    if (res.unconfirmed) throw res;", ""]], async P => {
    const a = await patient(); await regTap(P, a); typeIn(P, 'hn', HN); await P.ev('lookup()'); P.$('chk').checked = true;
    const w = P.f.contentWindow, real = w.fetch; w.fetch = async (u, o) => { const r = await real.call(w, u, o); if (u !== '/api/bind') return r; w.fetch = real; return new w.Response(JSON.stringify({ok:false, error:'ขาด', unconfirmed:true}), {status:503}); };
    await P.ev('doBind(true)'); ok(!P.$('result').textContent.includes('ไม่สำเร็จ') && P.$('result').textContent.includes('กดยืนยันผูกบัตรอีกครั้ง'), P.$('result').textContent);
    await P.ev('doBind(true)'); ok(P.$('result').textContent.includes('ผูกบัตรสำเร็จ') && await regStatus(a) === 'pending_vn', P.$('result').textContent); }, '/'],
  ['two_screens_one_tap', 'เปิด 2 จอที่จุดเดียวกัน แตะครั้งเดียว: ได้ผลเดียว',
   null, async P => {
    const u = await card(); P.esi(2);
    const g = document.createElement('iframe'); document.getElementById('f').append(g); g.src = P.f.src; await new Promise(r => { g.onload = r; }); await sleep(500);
    P.ev("show({mode:'idle'})"); P.esi(2); g.contentDocument.querySelector('.esi[data-n="2"]').click(); await P.tap(u); await sleep(700);
    ok(await seen(u) === '2', await seen(u)); }],
];

(async () => {
  const rows = [], out = document.getElementById('o');
  // เบราว์เซอร์อาจหน่วงนาฬิกาเมื่อหน้าต่างถูกบัง ผลที่พึ่งเวลาจึงเชื่อไม่ได้: วัดช่วงที่นาฬิกาสะดุด แล้วทำใหม่ไม่ว่ารอบนั้นจะผ่านหรือไม่
  const LAG_MS = 100;
  let last = 0, lag = 0;
  setInterval(() => { const t = performance.now(); lag = Math.max(lag, t - last); last = t; }, 10);
  const once = async (cut, fn, path) => { await fault(null); await clearNoCard(); try { const P = await page(cut, path); localStorage.removeItem('nyflow-pending-' + P.ws); last = performance.now(); lag = 0; await fn(P); return 'PASS'; } catch (e) { return e.message; } };
  const attempt = async (...a) => {
    for (let i = 0; i < 4; i++) { const r = await once(...a); if (lag < LAG_MS || r.startsWith('guard text found')) return r; reruns++; }
    return 'TIMER_SLOW นาฬิกาเบราว์เซอร์สะดุด ' + Math.round(lag) + ' ms ให้เปิดหน้าต่างนี้ไว้ด้านหน้าแล้วรันใหม่';
  };
  let reruns = 0;
  BEDS = (await api('/api/health')).er_beds;
  if (BEDS.length < 2) { out.textContent = 'ERROR เริ่มชุดทดสอบด้วย LINK_ER_BEDS อย่างน้อย 2 ชื่อ เช่น กู้ชีพ 1,เตียง 1'; return; }
  const only = new URLSearchParams(location.search).get('only')?.split(',');
  for (const [name, what, cut, fn, path] of CASES.filter(c => !only || only.includes(c[0]))) {
    const row = {scenario:name, what, with_guard: await attempt(null, fn, path)};
    if (cut) { row.without_guard = await attempt(cut, fn, path); row.caught = row.without_guard !== 'PASS' && !/^(guard text found|TIMER_SLOW)/.test(row.without_guard); }
    rows.push(row); out.textContent = rows.map(r => JSON.stringify(r)).join('\n');
  }
  await fault(null);
  await api('/__result', {done:true, reruns, rows, agent:navigator.userAgent.replace(/.*(Chrome\/\d+).*/, '$1')});
  out.textContent += '\nDONE reruns=' + reruns;
})();
