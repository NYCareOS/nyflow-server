"""ทดสอบรับสแกนครบวงจรใน Docker ด้วยข้อมูลสมมติ: python3 scan-run.py <db image> <เลขวงเครือข่าย 1-250>"""
import json,os,re,secrets,shutil,socket,subprocess as sp,sys,tempfile,time,urllib.request,base64,pathlib,math
from datetime import datetime,timedelta,timezone
img,sub=sys.argv[1],int(sys.argv[2]);PKG=pathlib.Path(__file__).resolve().parent.parent/'nyflow-insight';IMG=os.environ.get('NYFLOW_TEST_IMAGE','nyflow-insight:1.1-scan')
S=lambda n=16:secrets.token_hex(n);root,ro,sro,view,rxk,erk=S(),S(8)+'$x#Y z',S(8)+'$s#',S(10),S(),S();tag=S(4);P='nysc'+tag;NET='nysc-net-'+tag;ip=lambda n:f'10.213.{sub}.{n}'
E=dict(os.environ,MYSQL_ROOT_PASSWORD=root);done=[]
def run(*a,inp=None,ok=True,cwd=None):
    r=sp.run(a,input=inp,text=True,stdout=sp.PIPE,stderr=sp.PIPE,env=E,cwd=cwd)
    if ok and r.returncode: raise SystemExit(f'{img}: failed {a[:3]} {r.stderr[-500:]}')
    return r
def ok(c,name,info=''):
    if not c: raise AssertionError(f'{img}: {name} {info}')
    done.append(name)
TH=(datetime.now(timezone.utc)+timedelta(hours=7)).replace(tzinfo=None,microsecond=0);f=lambda m:(TH+timedelta(minutes=m)).strftime('%Y-%m-%d %H:%M:%S')
DDL="""CREATE DATABASE hisim CHARACTER SET tis620;USE hisim;SET sql_mode='';
CREATE TABLE ovst(vn int primary key,hn int,vstdttm datetime,cln varchar(5),ovstost int,pname varchar(80),nrxtime int,drxtime int,key(vstdttm),key(hn));CREATE TABLE ovstdr(vn int,dct varchar(5),srvdttm datetime,key(vn));CREATE TABLE optriage(vn int,triage varchar(1));
CREATE TABLE oapp(hn int,vstdate date,fudate date);CREATE TABLE q4u_queue(service_point_id int,date_create datetime,datestart datetime,is_cancel char(1),cancelled_at datetime);CREATE TABLE ipt(ward varchar(2),rgtdate date,dchdate date);
CREATE TABLE lbbk(vn int,ln int,senddate date,sendtime int,srvdate date,srvtime int,approvedate date,approvetime int);CREATE TABLE xryrqt(vn int,rqttime int);CREATE TABLE cln(cln varchar(5),namecln varchar(80));CREATE TABLE xryrgt(vn int,xrytime int);CREATE TABLE prsc(vn int,prscno int,key(vn),key(prscno));CREATE TABLE prscpoint(prscno int,prtdttm datetime,key(prscno));
CREATE TABLE rcpt(vn int,rcpttime varchar(4));CREATE TABLE dt(vn int,dn int);CREATE TABLE dtdx(id int primary key,dn int,dtxtime int);SET NAMES utf8mb4;"""
fill=lambda name,pw:(PKG/'sql'/name).read_text().replace('<DB>','hisim').replace('<APP_IP>','%').replace('<PASSWORD>',pw)
tmp=pathlib.Path(tempfile.mkdtemp(prefix='nysc'));app=tmp/'app';db=None;boxes=[]
dc=lambda *a,ok=True:run('docker','compose','-p',P,*a,cwd=app,ok=ok)
try:
    run('docker','network','create','--subnet',f'10.213.{sub}.0/24',NET)
    db=run('docker','run','-d','--name','nysc-db-'+tag,'--network',NET,'--ip',ip(5),'-e','MYSQL_ROOT_PASSWORD',img).stdout.strip()
    cli=lambda s,u='root',pw=root,ok=True:run('docker','exec','-e','MYSQL_PWD='+pw,'-i',db,'mysql','--default-character-set=utf8mb4','-h127.0.0.1','-u'+u,'-NB',inp=s,ok=ok)
    for _ in range(240):
        if cli('SELECT 1',ok=False).returncode==0: break
        time.sleep(.5)
    cli(DDL+fill('create-user.sql',ro)+fill('create-scan-user.sql',sro))
    # 8 คนห้องยา 6 คน ER 3 คนที่หาใบยาไม่พบ; ใบยาเก่าถูกคัดลอกแล้ว แต่ใบล่าสุดยังไม่ถึงฐานสำรอง
    rx=[('900101',12),('900102',25),('0312',7),('41',33),('58231',18),('7',41),('900107',9),('900108',60)];er=[('800201',4),('800202',11),('800203',6),('80204',19),('0805',8),('800206',15)];miss=['700301','700302','700303']
    A=-5;vn=5000000;late=[]
    for hn,w in rx: vn+=1;cli(f"INSERT INTO hisim.ovst(vn,hn,vstdttm,cln,ovstost,pname) VALUES({vn},{int(hn)},'{f(A-90)}','10100',1,'นายสมมติ');INSERT INTO hisim.prsc VALUES({vn},{vn+1000000});INSERT INTO hisim.prscpoint VALUES({vn+1000000},'{f(A-85)}');");late.append(f"INSERT INTO hisim.prsc VALUES({vn},{vn+2000000});INSERT INTO hisim.prscpoint VALUES({vn+2000000},'{f(A-w)}'),({vn+2000000},'{f(A-w+1)}');")
    for hn,w in er: vn+=1;late.append(f"INSERT INTO hisim.ovst(vn,hn,vstdttm,cln,ovstost,pname) VALUES({vn},{int(hn)},'{f(A-w)}','20100',1,'นายสมมติ');")
    s=socket.socket();s.bind(('127.0.0.1',0));web=s.getsockname()[1];s2=socket.socket();s2.bind(('127.0.0.1',0));scan=s2.getsockname()[1];s.close();s2.close()
    shutil.copytree(PKG,app,ignore=shutil.ignore_patterns('node_modules','.env'))
    y=app/'docker-compose.yml';y.write_text(y.read_text().replace('nyflow-insight:1.1-scan',IMG))
    (app/'test.yml').write_text(f"services:\n  nyflow:\n    networks:\n      default: {{ipv4_address: {ip(10)}}}\nnetworks:\n  default: {{external: true, name: {NET}}}\n")
    def conf(extra='',on=True,user='nyflow_scan_ro',spw=sro,pub=''):
        (app/'.env').write_text(f"DB_HOST={ip(5)}\nDB_NAME=hisim\nDB_USER=nyflow\nDB_PASSWORD='{ro}'\nDB_PUBLIC_KEY='{pub}'\nVIEW_PASSWORD='{view}'\nWEB_PORT=127.0.0.1:{web}\n"+(f"COMPOSE_FILE=docker-compose.yml:docker-compose.scan.yml:test.yml\nSCAN_PORT=127.0.0.1:{scan}\nSCAN_DB_USER={user}\nSCAN_DB_PASSWORD='{spw}'\nRX_ALLOWED_IP={ip(21)}\nRX_SCANNER_KEY='{rxk}'\nRX_SCREEN_IP={ip(31)}\nER_ALLOWED_IP={ip(22)}\nER_SCANNER_KEY='{erk}'\nER_SCREEN_IP={ip(31)}\n" if on else "COMPOSE_FILE=docker-compose.yml:test.yml\n")+extra)
    pub=cli("SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'").stdout.split('\t',1)[1].replace('\\n','').strip() if '8.0' in img else ''
    web_get=lambda p,auth=True:json.loads(urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{web}{p}',headers={'Authorization':'Basic '+base64.b64encode(f'nyflow:{view}'.encode()).decode()} if auth else {}),timeout=10).read())
    def wait(fn,sec=90):
        for _ in range(sec*2):
            try:
                r=fn()
                if r: return r
            except (OSError,ValueError): pass
            time.sleep(.5)
        raise AssertionError(f'{img}: timeout '+dc('logs','--no-color').stdout[-900:])
    # ปิดตัวรับสแกน: Insight ต้องทำงานเหมือนเดิมและไม่เปิดพอร์ต
    conf(on=False,pub=pub);dc('up','-d','--no-build');h=wait(lambda:(lambda h:h['data']!='starting' and h)(web_get('/health',False)));ok(h['scan']=='off' and web_get('/api/data')['scan']==dict(state='off',updatedAt=None,rooms=[],receive=None,days=[]),'scan off by default',h)
    ok('8090/tcp ->' not in run('docker','port',dc('ps','-q').stdout.strip()).stdout,'scan port closed when off')
    dc('down');conf(user='nyflow',spw=ro,pub=pub);ok('บัญชีจับคู่สแกน: ผ่าน' in dc('run','--rm','--no-deps','nyflow','--check-scan').stdout,'single unified account accepted')
    conf(pub=pub);r=dc('run','--rm','--no-deps','nyflow','--check-scan').stdout;ok('บัญชีจับคู่สแกน: ผ่าน' in r and 'ovst: มี' in r and r.count('พร้อม')==2,'check-scan',r)
    dc('up','-d','--no-build','--force-recreate');wait(lambda:web_get('/health',False)['scan']=='ok');app_id=dc('ps','-q').stdout.strip()
    # กล่องและจอจำลอง แต่ละตัวมี IP ของตัวเอง
    JS="const[,u,c]=process.argv;(async()=>{const o=[];for(const[m,p,k,b]of JSON.parse(c)){const r=await fetch(u+p,{method:m,headers:k?{'X-Scanner-Key':k}:{},body:b?JSON.stringify(b):undefined});o.push([r.status,await r.text()])}console.log(JSON.stringify(o))})()"
    for n in(21,22,31,40): boxes.append(f'nysc-b{n}-{tag}');run('docker','run','-d','--name',boxes[-1],'--network',NET,'--ip',ip(n),'--entrypoint','sleep',IMG,'3600')
    call=lambda n,*c:json.loads(run('docker','exec',f'nysc-b{n}-{tag}','node','-e',JS,f'http://{ip(10)}:8090',json.dumps(c)).stdout)
    b=lambda hn,i,st='OPD-RX-1':{'code_type':'hn','code_value':hn,'station':st,'client_scan_id':i,'dispensed_at':f(A)}
    ck=lambda k:('POST','/api/scanner/check',k,None);d=lambda k,x:('POST','/api/dispense',k,x)
    r=call(21,('GET','/health',None,None),ck(rxk),ck(erk));ok(r==[[200,'{"mode":"scan_only","status":"ok"}'],[200,'{"check":"rx1","result":"ready"}'],[401,'{"check":"rx1","result":"key_rejected"}']],'box check',r)
    ok([x[0] for x in call(40,('GET','/health',None,None),ck(rxk),d('wrong-key-wrong-key',b('1','x')),('GET','/api/notify',None,None))]==[403,403,401,403],'other ip blocked, box told to keep its scan')
    try: urllib.request.urlopen(f'http://127.0.0.1:{scan}/health',timeout=5);c=200
    except urllib.error.HTTPError as x: c=x.code
    ok(c==403,'published port reaches receiver and blocks unknown ip',c)
    r=call(21,*[d(rxk,b(hn,f'r-{i}')) for i,hn in enumerate([x[0] for x in rx]+miss)]);ok(all(x==[201,'{"ok":true,"status":"saved","saved":1}'] for x in r),'pharmacy scans saved at once',r)
    r=call(22,*[d(erk,b(hn,f'e-{i}')) for i,(hn,_) in enumerate(er)]);ok(all(x[0]==201 for x in r),'er scans saved (box still says OPD-RX-1)',r)
    r=call(21,d(rxk,b(rx[0][0],'r-0')),d(rxk,b('00312','r-new')),d(rxk,b('1234567','bad')),d('wrong-key-wrong-key',b('1','k')));ok([x[0] for x in r]==[200,200,400,401] and 'already_dispensed' in r[1][1],'retry, repeat, bad hn, bad key',r)
    n1,n2=[json.loads(x[1]) for x in call(31,('GET','/api/notify?room=pharmacy&since=0',None,None),('GET','/api/notify?room=er&since=0',None,None))]
    ok([e['sound'] for e in n1['events']]==['saved']*11+['already_dispensed','invalid_hn','key_rejected'] and [(e['color'],e['sound']) for e in n2['events']]==[('green','er_saved')]*6 and all(set(e)=={'id','color','sound'} for e in n1['events']+n2['events']),'screens',n1)
    # /data อ่านจากใน container เพื่อค้น HN/VN สมมติ
    files=lambda:json.loads(run('docker','exec',app_id,'node','-e',"const f=require('fs');console.log(JSON.stringify(Object.fromEntries(f.readdirSync('/data').map(x=>[x,[f.readFileSync('/data/'+x,'utf8'),(f.statSync('/data/'+x).mode&0o777).toString(8)]]))))").stdout)
    ids=[x[0] for x in rx+er]+miss;vns=[str(x) for x in range(5000001,vn+1)]+[str(x+k) for x in range(5000001,5000009) for k in(1000000,2000000)]
    LONG=[x for x in ids if len(x)>=5]+vns;leak=lambda t:[x for x in LONG if re.search(rf'(?<!\d){x}(?!\d)',t)]
    mt=lambda:float(run('docker','exec',app_id,'stat','-c','%Y','/data/scan-report.json').stdout);m0=mt();wait(lambda:mt()>m0,70);F=files();ok(len(json.loads(F['scan-queue.json'][0])['pending'])==17 and F['scan-queue.json'][1]=='600','PENDING_MATCH while replica is behind, file mode 600',F['scan-queue.json'])
    ok(not leak(F['scan-report.json'][0]+F['latest.json'][0]) and json.loads(F['scan-report.json'][0])['days']=={},'reporting has nothing yet')
    # เปิดใหม่กลางทาง: รายการรอไม่หาย
    dc('restart');wait(lambda:web_get('/health',False)['scan']=='ok');ok(call(21,d(rxk,b(rx[0][0],'r-after')))[0][0]==200,'repeat still blocked after restart')
    # ฐานสำรองตามทัน
    cli(''.join(late)+f"INSERT INTO hisim.ovst(vn,hn,vstdttm,cln,ovstost,pname) VALUES(4999999,1,'{f(A+1)}','10100',1,'x');INSERT INTO hisim.prsc VALUES(4999999,8999999);INSERT INTO hisim.prscpoint VALUES(8999999,'{f(A+1)}');");wait(lambda:not [x for x in json.loads(files()['scan-queue.json'][0])['pending'] if x['hn'] not in miss],100)
    F=files();q=json.loads(F['scan-queue.json'][0]);ok([x['hn'] for x in q['pending']]==miss,'only unmatched still waiting')
    day=f(A)[:10];R=json.loads(F['scan-report.json'][0])['days'][day]
    def st(v):
        v=sorted(v);g=lambda p:(lambda h:math.floor(v[int(h)]+(v[min(int(h)+1,len(v)-1)]-v[int(h)])*(h%1)+.5))((len(v)-1)*p);return dict(n=len(v),med=g(.5),p25=g(.25),p75=g(.75),p80=g(.8),miss=0,bad=0,dup=0)
    ok(R=={'pharmacy':st([w for _,w in rx]),'er':st([w for _,w in er])},'median/P25/P75/P80 match independent calculation',(R,st([w for _,w in rx]),st([w for _,w in er])))
    W=web_get('/api/data')['scan'];ok(W['state']=='ok' and len(W['days'])==8 and next(x for x in W['days'] if x['day']==day)==dict(day=day,**{r:{k:x[k] for k in('n','med','p25','p75','p80')}|{'left':0} for r,x in R.items()}) and not leak(json.dumps(W)),'web api gives n and stats only',W)
    ok(W['receive']['week'] is None and W['receive']['today']==dict(n=8,days=1,pct=100,bound=0,hid=False,med=90,p25=90,p75=90,p80=90),'registration to receiving medicine is 90 minutes for all 8',W['receive'])
    # เลื่อนเวลาสแกนที่หาไม่พบให้เกิน 60 นาที แล้วต้องลบ HN
    dc('stop');edit="const f=require('fs'),p='/data/scan-queue.json',q=JSON.parse(f.readFileSync(p));q.pending.forEach(x=>x.at-=36e5);f.writeFileSync(p,JSON.stringify(q))";vol=P+'_nyflow-data'
    run('docker','run','--rm','-v',vol+':/data','--entrypoint','node',IMG,'-e',edit);dc('start');app_id=dc('ps','-q').stdout.strip();wait(lambda:not json.loads(files()['scan-queue.json'][0])['pending'],100);wait(lambda:'"miss":-1' in files()['scan-report.json'][0])
    F=files();allt='\n'.join(x[0] for x in F.values());ok(sorted(F)==['compare.json','latest.json','scan-queue.json','scan-report.json'] and not leak(allt) and '"hn"' not in allt and '"vn"' not in allt,'no HN/VN/prescription number in any file',(sorted(F),leak(allt)))
    lg=dc('logs','--no-color').stdout;ok(not leak(lg+json.dumps([n1,n2])) and not any(x in lg for x in(ro,sro,view,rxk,erk,'สมมติ')),'no HN/VN/secrets in log or screens',leak(lg))
    ok('ERROR 1143' in cli('SELECT pname FROM hisim.ovst','nyflow_scan_ro',sro,False).stderr and cli("UPDATE hisim.ovst SET cln='1'",'nyflow_scan_ro',sro,False).returncode and cli('SELECT * FROM hisim.lbbk','nyflow_scan_ro',sro,False).returncode,'scan account limited')
    # ฐานล่ม: ยังรับสแกนได้
    run('docker','stop','-t','3',db);r=call(21,d(rxk,b('900555','down')));ok(r[0][0]==201,'scan accepted while database is down',r);wait(lambda:web_get('/health',False)['scan']=='degraded',100);ok(call(21,('GET','/health',None,None),ck(rxk))[0][1]=='{"mode":"scan_only","status":"degraded"}','box sees degraded, still ready')
    print(img,'PASS',len(done),'checks');print('  Reporting DB:',json.dumps(json.loads(F['scan-report.json'][0]),ensure_ascii=False))
finally:
    for x in boxes: run('docker','rm','-f',x,ok=False)
    if app.exists(): dc('down','-v',ok=False)
    if db: run('docker','rm','-fv',db,ok=False)
    run('docker','network','rm',NET,ok=False);shutil.rmtree(tmp,ignore_errors=True)
