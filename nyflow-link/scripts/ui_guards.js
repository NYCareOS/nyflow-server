// Browser scenarios for the guards inside triage.html. Loaded by /__run on scripts/fault_proxy.py.
// Each scenario runs on the real page (must pass), then with its guard cut out (must fail).
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = (path, body) => fetch(path, body === undefined ? {} : {method:'POST', body:JSON.stringify(body)}).then(r => r.json());
const fault = f => api('/__fault', f || null);
const ok = (c, info) => { if (!c) throw new Error(String(info)); };
let n = 0;
const newUid = () => 'E' + Date.now().toString(16).slice(-6).toUpperCase() + (n++ % 16).toString(16).toUpperCase();
async function card() { const uid = newUid(), r = await api('/api/cards/register', {uid, label:'UI-' + uid}); ok(r.ok, 'card ' + r.message); return uid; }

async function page(cut) {
  const ws = 'WS-UI-' + newUid(), f = document.createElement('iframe');
  f.style = 'width:1200px;height:760px'; document.getElementById('f').replaceChildren(f);
  const P = {ws, f, async load() {
    f.src = '/triage?ws=' + ws + '&cut=' + encodeURIComponent(JSON.stringify(cut || [])) + '&n=' + newUid();
    await new Promise(r => { f.onload = r; });
    ok(f.contentWindow.eval('typeof show') === 'function', f.contentDocument.body.innerText.slice(0, 150));
    await P.until(() => P.ev('live'), 'page not connected');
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
   [["if (document.hidden && ['armed','link','switch'].includes(S.mode))", "if (false)"]], async P => {
    const u = await card(); P.esi(2); Object.defineProperty(P.f.contentDocument, 'hidden', {value:true, configurable:true}); P.f.contentDocument.dispatchEvent(new Event('visibilitychange'));
    delete P.f.contentDocument.hidden; await P.tap(u); await sleep(400); ok(await seen(u) === 'free', 'ESI ค้างไปลงบัตรคนถัดไป'); }],
  ['confirm_on_screen', 'ประเมินซ้ำต้องเห็นค่าเดิมและกดยืนยันก่อน',
   [["const needsConfirm = c => c.encounter &&", "const needsConfirm = c => false && c.encounter &&"], ["needsConfirm(c) ? confirmCard() : saveCard(false);\n  }", "needsConfirm(c) ? confirmCard() : saveCard(true);\n  }"]], async P => {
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
  ['two_screens_one_tap', 'เปิด 2 จอที่จุดเดียวกัน แตะครั้งเดียว: ได้ผลเดียว',
   null, async P => {
    const u = await card(); P.esi(2);
    const g = document.createElement('iframe'); document.getElementById('f').append(g); g.src = P.f.src; await new Promise(r => { g.onload = r; }); await sleep(500);
    P.ev("show({mode:'idle'})"); P.esi(2); g.contentDocument.querySelector('.esi[data-n="2"]').click(); await P.tap(u); await sleep(700);
    ok(await seen(u) === '2', await seen(u)); }],
];

(async () => {
  const rows = [], out = document.getElementById('o');
  const attempt = async (cut, fn) => { await fault(null); try { const P = await page(cut); localStorage.removeItem('nyflow-pending-' + P.ws); await fn(P); return 'PASS'; } catch (e) { return e.message; } };
  for (const [name, what, cut, fn] of CASES) {
    const row = {scenario:name, what, with_guard: await attempt(null, fn)};
    if (cut) { row.without_guard = await attempt(cut, fn); row.caught = row.without_guard !== 'PASS' && !row.without_guard.startsWith('guard text found'); }
    rows.push(row); out.textContent = rows.map(r => JSON.stringify(r)).join('\n');
  }
  await fault(null);
  await api('/__result', {done:true, rows, agent:navigator.userAgent.replace(/.*(Chrome\/\d+).*/, '$1')});
  out.textContent += '\nDONE';
})();
