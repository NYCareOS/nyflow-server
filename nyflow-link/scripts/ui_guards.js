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
    for (let t = 0; !P.ev(reg ? 'es.readyState === 1' : 'live'); t++) { ok(t < 160, 'page not connected'); await sleep(25); }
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
// ผู้ป่วยสมมติที่คัดกรองแล้วพร้อมบัตร
async function patient(esi = 3) { const uid = await card(), r = await api('/api/triage/record', {workstation_id:'WS-UI-LOOK', card_uid:uid, esi, idempotency_key:'ui-pt-' + uid}); ok(r.ok, r.message); return {uid, enc:r.encounter_id}; }
const HN = '000012345', HN2 = '000099999';
const regStatus = async p => (await api('/api/triage/case?id=' + p.enc)).encounter.registration_status;
const typeIn = (P, id, v) => { P.$(id).value = v; P.$(id).dispatchEvent(new P.f.contentWindow.Event('input', {bubbles:true})); };
async function openBind(P, p) { await P.tap(p.uid); await P.until(() => P.mode() === 'card' && P.ev('S.card.card_uid') === p.uid, 'no card'); }
async function findHn(P, hn) { typeIn(P, 'bindHn', hn); P.$('btnBindLookup').click(); await P.until(() => P.ev('bindState.hn') === hn, 'lookup'); }
async function regTap(P, p) { await api('/api/demo/tap', {workstation_id:P.ws, card_uid:p.uid, view:'registration'}); for (let t = 0; P.ev('sess && sess.card_label') !== 'UI-' + p.uid; t++) { ok(t < 160, 'no tap on registration'); await sleep(25); } }
const bedCount = async bed => (await api('/api/triage/open-cases')).cases.filter(x => x.bed_label === bed).length;

const CASES = [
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
    P.esi(1); const bed = P.$('bed').value = 'BED-' + newUid(); await fault({path:'/api/triage/record-no-card', mode:'drop_reply', times:1});
    P.btn('บันทึก'); await P.until(() => P.mode() === 'error', 'no error'); P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'not saved');
    ok(await bedCount(bed) === 1, 'patients=' + await bedCount(bed)); }],
  ['no_false_success', 'ระบบไม่ตอบ ต้องไม่ขึ้นว่าบันทึกแล้ว',
   [["catch { r = {ok:false, outcome:'NETWORK',", "catch { r = {ok:true, outcome:'RECORDED', esi:body.esi, card_label:'?', triaged_at:Date.now(), encounter:{},"]], async P => {
    const a = await card(); await P.tap(a); await P.until(() => P.mode() === 'card', 'no card'); await fault({path:'/api/triage/record', mode:'refuse', times:1});
    P.esi(3); await P.until(() => P.mode() !== 'saving', 'stuck'); ok(P.title().includes('ยังไม่ยืนยัน'), P.title()); }],
  ['reload_keeps_unconfirmed', 'ไฟดับหรือรีโหลดหลังฐานบันทึกแล้วแต่จอยังไม่รู้: เปิดใหม่ต้องเตือน และส่งซ้ำแล้วไม่ซ้ำราย',
   [["    remember({path, body, ctx, at:Date.now()});", ""]], async P => {
    P.esi(2); const bed = P.$('bed').value = 'BED-' + newUid(); await fault({path:'/api/triage/record-no-card', mode:'delay', seconds:0.8, times:1});
    P.btn('บันทึก'); await sleep(150); await P.load(); await sleep(1200);
    ok(P.title().includes('ยังไม่ยืนยันก่อนหน้าจอปิด'), 'เปิดใหม่แล้วไม่เตือน: ' + P.title()); P.btn('ลองบันทึก'); await P.until(() => P.mode() === 'done', 'not saved');
    ok(await bedCount(bed) === 1, 'patients=' + await bedCount(bed)); await P.load(); ok(P.mode() === 'idle', 'ยังเตือนทั้งที่ยืนยันแล้ว'); }],
  ['leave_page_clears', 'สลับไปหน้าอื่นแล้วกลับมา ESI ที่เลือกค้างต้องหาย',
   [["if (document.hidden && (['armed','link','switch'].includes(S.mode) || (S.mode === 'confirm' && S.ack)))", "if (false)"]], async P => {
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
  ['fields_cleared', 'เตียงที่พิมพ์ของรายก่อนต้องไม่ติดไปรายถัดไป',
   [["if (!keep) { $('bed').value = '';", "if (!keep) {"]], async P => {
    P.esi(1); P.$('bed').value = 'BED-' + newUid(); P.btn('บันทึก'); await P.until(() => P.mode() === 'done', 'not saved'); await sleep(1100);
    P.esi(2); ok(P.$('bed').value === '', 'เตียงเดิมค้าง ' + P.$('bed').value); }],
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
    const red = await card(1), yellow = await card(3), bed = 'BED-' + newUid();
    const r = await api('/api/triage/record-no-card', {workstation_id:P.ws, esi:3, bed_label:bed, idempotency_key:'ui-nocard-' + red}); ok(r.ok, r.message);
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
   [["expected_revision: e?.revision ?? null, card_level_ack,\n    reason", "card_level_ack,\n    reason"]], async P => {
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
  ['two_screens_one_tap', 'เปิด 2 จอที่จุดเดียวกัน แตะครั้งเดียว: ได้ผลเดียว',
   null, async P => {
    const u = await card(); P.esi(2);
    const g = document.createElement('iframe'); document.getElementById('f').append(g); g.src = P.f.src; await new Promise(r => { g.onload = r; }); await sleep(500);
    P.ev("show({mode:'idle'})"); P.esi(2); g.contentDocument.querySelector('.esi[data-n="2"]').click(); await P.tap(u); await sleep(700);
    ok(await seen(u) === '2', await seen(u)); }],
];

(async () => {
  const rows = [], out = document.getElementById('o');
  const attempt = async (cut, fn, path) => { await fault(null); try { const P = await page(cut, path); localStorage.removeItem('nyflow-pending-' + P.ws); await fn(P); return 'PASS'; } catch (e) { return e.message; } };
  for (const [name, what, cut, fn, path] of CASES) {
    const row = {scenario:name, what, with_guard: await attempt(null, fn, path)};
    if (cut) { row.without_guard = await attempt(cut, fn, path); row.caught = row.without_guard !== 'PASS' && !row.without_guard.startsWith('guard text found'); }
    rows.push(row); out.textContent = rows.map(r => JSON.stringify(r)).join('\n');
  }
  await fault(null);
  await api('/__result', {done:true, rows, agent:navigator.userAgent.replace(/.*(Chrome\/\d+).*/, '$1')});
  out.textContent += '\nDONE';
})();
