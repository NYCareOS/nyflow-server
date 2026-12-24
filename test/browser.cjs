const {chromium}=require(process.argv[2]),assert=require('assert'),path=require('path'),c=JSON.parse(require('fs').readFileSync(process.argv[3]));
(async()=>{const b=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try{for(const [w,h] of [[1280,900],[390,844],[1920,1080]]){
 const x=await b.newContext({viewport:{width:w,height:h},httpCredentials:{username:'nyflow',password:c.pw}}),p=await x.newPage(),err=[];
 p.on('pageerror',e=>err.push(e.message));p.on('console',m=>m.type()==='error'&&err.push(m.text()));
 await p.goto(c.url);await p.waitForSelector('.kpis');
 for(const [i,t] of ['#tToday','#tWeek'].entries()){await p.click(t);const s=await p.locator('main').innerText();
  assert(s.includes(c.all[i]+' ครั้ง'),'total '+t);assert(!/undefined|NaN|null|Infinity/.test(s));assert(!s.includes('ดึงข้อมูลส่วนนี้ไม่ได้'));
  for(const id of await p.locator('#clin option').evaluateAll(o=>o.map(x=>x.value))){await p.selectOption('#clin',id);assert.equal(await p.locator('#when i').count(),i?31:24);
   assert(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth)<=1,'overflow')}
  await p.selectOption('#clin','all');await p.screenshot({path:path.join(__dirname,`shot-${w}-${i?'week':'today'}.png`),fullPage:true})}
 assert.deepEqual(err.filter(e=>!/favicon/.test(e)),[]);
 // เครื่องกลางติดต่อไม่ได้ / ข้อมูลข้ามวัน / ฐานหลุด
 const d=await (await x.request.get(c.url+'api/data')).json();
 const see=async(body,text)=>{await p.route('**/api/data',r=>body?r.fulfill({json:body}):r.abort());await p.reload();await p.waitForFunction(t=>document.querySelector('#alert').innerText.includes(t),text);await p.unroute('**/api/data')};
 await see(null,'ติดต่อเครื่องกลาง NYFlow Insight ไม่ได้');
 await see({...d,status:{...d.status,error:'network'}},'ต่อฐานข้อมูลไม่ได้');
 await see({...d,status:{...d.status,now:'2099-01-01 00:10'}},'ยังไม่มีข้อมูลของวันนี้');
 await see({...d,today:{...d.today,balanced:false}},'ยอดบางส่วนไม่ตรงกัน');
 await see({...d,status:{...d.status,stale:true,latestAge:45}},'ไม่มีรายการใหม่มา 45 นาที');
 // การ์ดสแกน ข้อมูลสมมติ
 const show=async(scan,extra={})=>{await p.unroute('**/api/data').catch(()=>{});await p.route('**/api/data',r=>r.fulfill({json:{...d,...extra,scan}}));await p.reload();await p.waitForSelector('#scan h2')},txt=()=>p.locator('#scan').innerText();
 assert.equal(d.scan.state,'off');const hid={med:null,p25:null,p75:null,p80:null},dy=[14,15,16,17,18,19,20].map((k,i)=>({day:'2026-12-'+k,pharmacy:{n:40+i,med:18+i,p25:11,p75:29,p80:33},er:i===2?{n:-3,left:-3,...hid}:i===3?null:{n:12,med:6,p25:3,p75:10,p80:12}}));
 const full={state:'ok',updatedAt:'2026-12-21 10:30',rooms:['pharmacy','er'],week:{from:'2026-12-14',until:'2026-12-20'},receive:null,days:[...dy,{day:'2026-12-21',pharmacy:{n:1235,med:21,p25:12,p75:34,p80:38},er:{n:-3,...hid}}]};
 await show(full);let s=await txt();for(const k of ['ราว 1,235','21 นาที','12-34 นาที','38 นาที','0–4'])assert(s.includes(k),k+s);await p.locator('#scan').screenshot({path:path.join(__dirname,`shot-scan-${w}-today.png`)});
 await p.click('#tWeek');s=await txt();assert(s.includes('จ. 14 ห้องยา')&&s.includes('14 ธ.ค. 2569 ถึง 20 ธ.ค. 2569')&&!s.includes('1,235')&&!s.includes('พฤ. 17 ER'),s);assert.equal(await p.locator('#scan tbody tr').count(),13);assert(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth)<=1,'scan overflow');await p.locator('#scan').screenshot({path:path.join(__dirname,`shot-scan-${w}-week.png`)});
 const off={state:'off',updatedAt:null,rooms:[],days:[]},empty={...full,days:full.days.map(x=>({day:x.day,pharmacy:null,er:null}))};
 for(const [v,want,extra] of [[off,'ยังไม่ได้เปิดตัวรับสแกน'],[undefined,'ยังไม่ได้เปิดตัวรับสแกน'],[null,'ยังไม่ได้เปิดตัวรับสแกน'],[{...full,days:[],updatedAt:null,state:'error'},'ตัวรับสแกนไม่ทำงาน'],[{...full,state:'degraded'},'จับคู่เวลากับฐานข้อมูลไม่ได้ชั่วคราว'],[empty,'ยังไม่มี'],[{state:'ok'},'แสดงผลสแกนไม่ได้'],[{...full,rooms:['er']},'ER'],[full,'1,235',{today:null,week:null}]]){
  await show(v,extra);s=await p.locator('main').innerText();assert(s.includes(want),want+s);assert(!/undefined|NaN|null/.test(s),want);assert.equal(await p.locator('.kpis').count(),extra?0:1);if(v&&v.rooms&&v.rooms.length===1)assert(!(await txt()).includes('ห้องยา'));
  if(v===empty){await p.click('#tWeek');assert((await txt()).includes('ยังไม่มีผลสแกนของสัปดาห์ที่จบแล้ว'))}}
 assert.deepEqual(err.filter(e=>!/favicon|ERR_FAILED/.test(e)),[]);
 console.log('browser',w,'ok')}console.log('browser PASS')}finally{await b.close()}})().catch(e=>{console.error(e);process.exit(1)});
