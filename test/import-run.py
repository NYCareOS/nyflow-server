"""ทดสอบหน้านำเข้าไฟล์สแกนเก่า (/boxes) ใน Docker ผ่าน HTTPS จริงและ Chrome จริง ใช้ข้อมูลสมมติเท่านั้น
python3 test/import-run.py <db image> <single|split> <โฟลเดอร์ playwright-core> <โฟลเดอร์เก็บภาพ>"""
import base64,json,math,os,pathlib,random,re,secrets,shutil,socket,subprocess as sp,sys,tempfile,time,urllib.error,urllib.request
from datetime import datetime,timedelta,timezone
dbimg,mode,pwt,shots=sys.argv[1:5];ref='worktree';ROOT=pathlib.Path(__file__).resolve().parent.parent;shots=pathlib.Path(shots).resolve();shots.mkdir(parents=True,exist_ok=True)
tag=secrets.token_hex(3);P='nyimp'+tag;tmp=pathlib.Path(tempfile.mkdtemp(prefix='nyimp'));S=lambda n=12:secrets.token_hex(n)
root,ro,sro,view,key,adm,vie=[S() for _ in range(7)];checks=0;rnd=random.Random(7)
E={k:v for k,v in os.environ.items() if not k.startswith(('SCAN_','DB_','RX_','ER_'))}
def run(*a,inp=None,ok=True):
    r=sp.run(a,input=inp,text=True,capture_output=True,cwd=tmp,env=E)
    if ok and r.returncode: raise SystemExit(f'{ref}: {a[:6]} -> {r.stderr[-900:]} {r.stdout[-300:]}')
    return r
dc=lambda *a,**k:run('docker','compose','-p',P,*a,**k)
def ok(c,name,info=''):
    global checks
    if not c: raise AssertionError(f'{ref} [{name}] {info}')
    checks+=1
def wait(fn,sec=100):
    for _ in range(sec*2):
        try:
            r=fn()
            if r: return r
        except (OSError,ValueError): pass
        time.sleep(.5)
    raise AssertionError(f'{ref} timeout {fn} '+dc('logs','--no-color','--tail','15','server',ok=False).stdout)
NOW=(datetime.now(timezone.utc)+timedelta(hours=7)).replace(tzinfo=None,microsecond=0);F='%Y-%m-%d %H:%M:%S'
def port():
    s=socket.socket();s.bind(('127.0.0.1',0));n=s.getsockname()[1];s.close();return n
db=box=None
try:
    shutil.copytree(ROOT,tmp,dirs_exist_ok=True,ignore=shutil.ignore_patterns('.git','node_modules','.worktrees','.env'))
    pkg=tmp/('nyflow-insight' if (tmp/'nyflow-insight').exists() else 'NYFlow-Server')
    c=(tmp/'compose.yaml');t=re.sub(r'image: nyflow-suite-([\w-]+):local',rf'image: {P}-\1:test',c.read_text());c.write_text(t)
    web,scan,tls,tls2=[port() for _ in range(4)]
    def conf(ip):
        (tmp/'.env').write_text(f"COMPOSE_PROFILES=server,https\nHTTPS_HOST=localhost\nHTTPS_BIND=127.0.0.1\nHTTPS_LINK_PORT={tls2}\nHTTPS_SERVER_PORT={tls}\nLINK_GATEWAY_KEY={S(20)}\nDASHBOARD_GATEWAY_KEY={S(20)}\nSCAN_ADMINS=it:{adm}\nSCAN_VIEWERS=rx:{vie}\nTODAY_COUNTS=exact\nCOMPOSE_PROJECT_NAME={P}\nDB_HOST=hisdb\nDB_PORT=3306\nDB_NAME=hisim\nDB_USER={'nyflow' if mode=='single' else 'nyflow' if 'nyflow\'@' in (pkg/'sql/create-user.sql').read_text() else 'nyflow_ro'}\nDB_PASSWORD={ro}\nVIEW_PASSWORD={view}\nSERVER_BIND=127.0.0.1\nWEB_PORT={web}\nSCAN_BIND=127.0.0.1\nSCAN_PORT={scan}\nFETCH_MINUTES=5\nSTALE_DAY_MINUTES=30\nSTALE_NIGHT_MINUTES=120\nSCAN_PENDING_HOURS=24\n"+('' if mode=='single' else f'SCAN_DB_USER=nyflow_scan_ro\nSCAN_DB_PASSWORD={sro}\n')+(f'RX_ALLOWED_IP={ip}\nRX_SCANNER_KEY={key}\n' if ip else ''))
    conf('');dc('build','-q','server');dc('create','server')
    db=run('docker','run','-d','--name',P+'-db','--network',P+'_source','--network-alias','hisdb','-e','MYSQL_ROOT_PASSWORD='+root,'-e','MARIADB_ROOT_PASSWORD='+root,dbimg,*(['--default-authentication-plugin=mysql_native_password'] if dbimg=='mysql:8.0' else [])).stdout.strip()
    cl='mariadb' if 'maria' in dbimg else 'mysql'
    sql=lambda s,ok=True:run('docker','exec','-e','MYSQL_PWD='+root,'-i',db,cl,'--default-character-set=utf8mb4','-h127.0.0.1','-uroot','-NB',inp=s,ok=ok)
    wait(lambda:sql('SELECT 1',False).returncode==0,120)
    src=(tmp/'test/scan-run.py').read_text();DDL=re.search(r'DDL="""(.*?)"""',src,re.S)[1]
    fill=lambda n,pw:(pkg/'sql'/n).read_text().replace('<DB>','hisim').replace('<APP_IP>','%').replace('<PASSWORD>',pw)
    sql(DDL+fill('create-user.sql',ro)+('' if mode=='single' else fill('create-scan-user.sql',sro)))
    # ---- ข้อมูลสมมติ: สร้างคำตอบที่ถูกไว้ก่อน แล้วค่อยเขียนเป็น CSV/ฐาน
    vn=[5000000];rows=[];hns=set();csv={};truth={}
    def hn():
        while True:
            h=rnd.randint(100000,899999)
            if h not in hns: hns.add(h);return h
    def visit(h,at,prints,reg=90):
        vn[0]+=1;v=vn[0];rows.append(f"INSERT INTO hisim.ovst(vn,hn,vstdttm,cln,ovstost,pname) VALUES({v},{h},'{at-timedelta(minutes=reg):%F %T}','10100',1,'นายสมมติ');")
        for i,p in enumerate(prints): k=v*10+i;rows.append(f"INSERT INTO hisim.prsc(vn,prscno) VALUES({v},{k});INSERT INTO hisim.prscpoint(prscno,prtdttm) VALUES({k},'{at-timedelta(minutes=p):%F %T}');")
    def put(d,h,at): csv.setdefault(d,[]).append((at,h))
    def day(back,n,amb=0,miss=0,dup=0,rep=0):
        base=(NOW-timedelta(days=back)).replace(hour=9,minute=0,second=0);d=f'{base:%F}';w=[]
        for i in range(n):
            at=base+timedelta(minutes=3*i);h=hn();x=rnd.randint(1,75);w.append(x)
            visit(h,at,[x,x+20] if i%4==0 else [x]);put(d,str(h),at)     # หลายใบยา: ใช้ใบล่าสุด
            if i<rep: put(d,str(h),at+timedelta(minutes=5))              # ซ้ำใน 10 นาที: ไม่นับ
            if i<dup: put(d,str(h),at+timedelta(minutes=30))             # ใบเดิมหลัง 10 นาที: dup
        for i in range(amb):
            at=base+timedelta(hours=5,minutes=i);h=hn();visit(h,at,[30],200);visit(h,at,[10],60);put(d,str(h),at)
        for i in range(miss): put(d,str(hn()),base+timedelta(hours=6,minutes=i))
        truth[d]=dict(w=w,miss=miss,dup=dup,amb=amb);return d
    d4=day(4,22,amb=6,miss=5,dup=5,rep=4);d5=day(5,9,amb=2,miss=1);d6=day(6,3);d7=day(7,30);d30=day(30,12);d2=day(2,8);d400=day(400,8);bulk=[day(b,250) for b in range(40,70)] # ชุดใหญ่ 7,500 รายการ จับเวลา
    visit(hn(),NOW-timedelta(days=39),[5]) # โรงพยาบาลจริงมีใบยาทุกวัน ใช้ยืนยันว่าฐานสำรองตามเลยวันที่นำเข้าแล้ว
    h=4321;at=(NOW-timedelta(days=30)).replace(hour=11,minute=0,second=0);visit(h,at,[17]);put(d30,'004321',at);truth[d30]['w'].append(17) # ศูนย์นำหน้า
    # สแกนสดวันนี้ 6 คน + ใบยาใหม่กว่าเพื่อบอกว่าฐานตามทัน
    A=NOW-timedelta(minutes=5);live=[(hn(),x) for x in(6,14,22,31,45,58)];[visit(h,A,[x]) for h,x in live];visit(hn(),A+timedelta(minutes=2),[0],1)
    sql('SET NAMES utf8mb4;'+''.join(rows))
    old=tmp/'old-scans';old.mkdir();n=0
    for d,r in csv.items():
        L=[]
        for at,h in sorted(r): n+=1;L.append(f'{h},{at:%F %T},OPD-RX-1,id-{n}')
        if d==d7: L+=['00000,'+d+' 08:00:00,OPD-RX-1,t1','1234567,'+d+' 08:01:00,OPD-RX-1,t2',L[0]]  # QR ทดลอง 2 แบบ + แถวซ้ำ
        (old/f'scan-{d}.csv').write_text('\ufeffhn,dispensed_at,station,scan_id\r\n'+'\r\n'.join(L)+'\r\n',encoding='utf-8')
    # ---- สแกนสดจากกล่องจำลองตามสัญญา rxprod9
    box=run('docker','run','-d','--name',P+'-box','--network',P+'_source','--entrypoint','sleep',f'{P}-server:test' if 'image: '+P+'-server' in t else P+'-server','3600').stdout.strip()
    ip=json.loads(run('docker','inspect',box).stdout)[0]['NetworkSettings']['Networks'][P+'_source']['IPAddress']
    conf(ip)
    ck=dc('run','--rm','--no-deps','server','--check-scan').stdout;ok('บัญชีจับคู่สแกน: ผ่าน' in ck,'check-scan',ck)
    up=lambda:dc('up','-d','--no-build','server')
    get=lambda p:json.loads(urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{web}{p}',headers={'Authorization':'Basic '+base64.b64encode(f'nyflow:{view}'.encode()).decode()}),timeout=10).read())
    up();wait(lambda:get('/health').get('scan')=='ok')
    JS="const[,u,k,c]=process.argv;(async()=>{const o=[];for(const[p,b]of JSON.parse(c)){const r=await fetch(u+p,{method:'POST',headers:{'X-Scanner-Key':k},body:b?JSON.stringify(b):undefined});o.push([r.status,await r.text()])}console.log(JSON.stringify(o))})()"
    post=lambda *c,k=key:json.loads(run('docker','exec',box,'node','-e',JS,'http://server:8090',k,json.dumps(c)).stdout)
    one=lambda h,i:('/api/dispense',dict(code_type='hn',code_value=str(h),station='OPD-RX-1',client_scan_id=i,dispensed_at=f'{A:%F %T}'))
    r=post(('/api/scanner/check',None),*[one(h,f'L{i}') for i,(h,_) in enumerate(live)],one(live[0][0],'L0'));ok([x[0] for x in r]==[200]+[201]*6+[200] and '"ready"' in r[0][1],'live box contract',r)
    ok(post(one(1,'x'),k='wrong-wrong-wrong')[0][0]==401,'wrong key refused')
    today=f'{A:%F}';D=lambda d:next(x for x in get('/api/data')['scan']['days'] if x['day']==d)
    wait(lambda:(D(today).get('pharmacy') or {}).get('n')==6,130)
    def stat(v):
        v=sorted(v)
        def g(p):
            i=(len(v)-1)*p;a=int(i);return math.floor(v[a]+(v[min(a+1,len(v)-1)]-v[a])*(i-a)+.5)
        return dict(n=len(v),med=g(.5),p25=g(.25),p75=g(.75),p80=g(.8)) if len(v)>=5 else dict(n=-1 if v else 0,med=None,p25=None,p75=None,p80=None)
    pick=lambda x:{k:x[k] for k in('n','med','p25','p75','p80')}
    lt=stat([x for _,x in live]);ok(pick(D(today)['pharmacy'])==lt,'live scan on dashboard equals truth',(D(today),lt))
    # ---- นำเข้าผ่านหน้าเว็บ
    import ssl;ctx=ssl._create_unverified_context();dc('up','-d','--no-build','https');base=f'https://localhost:{tls}'
    def api(path,body=None,user='it',url=None,xh=True):
        pw=dict(it=adm,rx=vie).get(user,'x'*12);h={'Authorization':'Basic '+base64.b64encode(f'{user}:{pw}'.encode()).decode(),**({'X-NYFlow-Boxes':'1'} if xh else {})}
        try:
            q=urllib.request.urlopen(urllib.request.Request((url or base)+path,data=json.dumps(body).encode() if body is not None else None,headers=h),timeout=300,context=ctx if not url else None);return q.status,json.loads(q.read())
        except urllib.error.HTTPError as e:
            t=e.read().decode();return e.code,json.loads(t) if t.startswith('{') else t
    wait(lambda:api('/api/boxes')[0]==200,30)
    txtof=lambda ds:[dict(name=f'scan-{d}.csv',text=(old/f'scan-{d}.csv').read_text(encoding='utf-8')) for d in ds];I='/api/boxes/import'
    cont=dc('ps','-q','server').stdout.strip()
    files=lambda:json.loads(run('docker','exec',cont,'node','-e',"const f=require('fs');console.log(JSON.stringify(Object.fromEntries(f.readdirSync('/data').map(x=>[x,[f.readFileSync('/data/'+x,'utf8'),(f.statSync('/data/'+x).mode&0o777).toString(8)]]))))").stdout)
    rep=lambda:json.loads(files()['scan-report.json'][0])['days'];b4=rep();P1=dict(action='preview',files=txtof([d5]))
    ok(api(I,P1,'rx')[0]==403 and api(I,P1,'bad')[0]==401 and api(I,P1,xh=False)[0]==405,'viewer, wrong password, missing header refused')
    lan=run('docker','exec',box,'node','-e',"fetch('http://server:8080/api/boxes/import',{method:'POST',headers:{'X-NYFlow-Boxes':'1',Authorization:'Basic '+Buffer.from('it:'+process.argv[1]).toString('base64')},body:'{}'}).then(async r=>console.log(r.status,await r.text()))",adm).stdout;ok(lan.startswith('403') and 'https' in lan,'plain http refused',lan)
    ok('imports' not in api('/api/boxes',user='rx')[1],'viewer does not see import history')
    ok(api(I,dict(action='preview',files=[dict(name='x',text='x'*3200000)]))[0]==413,'too big refused')
    t=time.time();c,big=api(I,dict(action='preview',files=txtof(bulk)));took=time.time()-t;ok(c==200 and len(big['rows'])==30 and all(x['n']==250 for x in big['rows']),'bulk preview',(c,str(big)[:300]));ok(rep()==b4,'preview writes nothing')
    # หน้าเว็บจริงใน Chrome: เลือกไฟล์ ดูผล บันทึก ยกเลิก แล้วนำเข้าใหม่
    main=[d2,d4,d5,d6,d7,d30,d400];cfg=dict(base=base,user='it',pw=adm,vpw=vie,view=view,files=[str(old/f'scan-{d}.csv') for d in main],bad=str(tmp/'bad.csv'),shots=str(shots),day=d4,want=stat(truth[d4]['w']))
    (tmp/'bad.csv').write_text('a,b\n1,2\n');(tmp/'c.json').write_text(json.dumps(cfg));b=run('node',str(ROOT/'test/import-browser.cjs'),pwt,str(tmp/'c.json'),ok=False);ok(b.returncode==0,'browser',b.stdout[-1500:]+b.stderr[-1500:]);print(b.stdout.strip())
    R=rep();few=lambda v:-1 if 0<v<5 else v;Fz=files()
    for d in(d4,d5,d6,d7,d30): x,g=R[d]['pharmacy'],truth[d];ok(pick(x)==stat(g['w']) and (x['miss'],x['dup'],x['bad'])==(few(g['miss']),few(g['dup']),0),'day equals truth '+d,(x,stat(g['w']),g))
    ok(d2 not in R and d400 not in R and pick(R[today]['pharmacy'])==lt,'too new / too old skipped, today untouched');ok(Fz['scan-imports.json'][1]=='600','file mode')
    c,x=api(I,dict(action='preview',files=txtof(main)));ok(c==200 and x['id'] is None and rep()==R,'second import has nothing new')
    r=post(one(hn(),'after'));ok(r[0][0]==201,'live scan still accepted without restart',r)
    dc('restart','server');wait(lambda:get('/health').get('scan')=='ok');h=api('/api/boxes')[1]['imports'];ok(len(h)==2 and 'undone' in h[1] and 'undone' not in h[0] and rep()[d4]==R[d4],'history and totals survive restart',h)
    conf('');up();wait(lambda:get('/health').get('scan')=='ok');PD=lambda q:get('/api/period/data?'+q)['scan']['days'];wait(lambda:PD('date='+d4),20);cont=dc('ps','-q','server').stdout.strip()
    ok(PD('date='+d4)[0]['pharmacy']['n']==len(truth[d4]['w']),'imported days show even with no pharmacy box registered')
    allf=files();txt=json.dumps({k:v[0] for k,v in allf.items()})+dc('logs','--no-color','server','https').stdout+json.dumps([big,x,h])
    secret=[str(q) for q in hns if str(q) not in [z['hn'] for z in json.loads(allf['scan-queue.json'][0])['pending']]]+[root,ro,sro,view,key,adm,vie]
    ok(not [q for q in secret if re.search(rf'(?<![\d.]){q}(?!\d)',txt)],'no HN or secret in files, log, api',[re.findall(rf'.{{40}}(?<!\d){q}(?!\d).{{20}}',txt)[:1] for q in secret if re.search(rf'(?<![\d.]){q}(?!\d)',txt)][:3])
    print(f'{dbimg} {mode}: PASS {checks} | 7,500 scans preview {took:.1f} s')
finally:
    for x in(box,db):
        if x: run('docker','rm','-fv',x,ok=False)
    if (tmp/'.env').exists(): dc('down','-v','--rmi','all',ok=False)
    shutil.rmtree(tmp,ignore_errors=True)
