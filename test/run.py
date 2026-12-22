"""ทดสอบชุดติดตั้งครบวงจรด้วยข้อมูลสมมติ: python3 run.py <db image> [--keep-for-browser]"""
import base64,json,os,random,re,secrets,shutil,subprocess as sp,sys,tempfile,time,urllib.request,urllib.error,pathlib
from collections import Counter
from datetime import datetime,timedelta,timezone
img=sys.argv[1];PKG=pathlib.Path(__file__).resolve().parent.parent/'NYFlow-Server'
root=secrets.token_hex(16);ro=secrets.token_hex(8)+"$x#Y z$HOME";rw=secrets.token_hex(16);view=secrets.token_hex(10)+'$a#'
tag=re.sub(r'\W','',img)+secrets.token_hex(3);E=dict(os.environ,MYSQL_ROOT_PASSWORD=root);R=random.Random(7)
def run(*a,inp=None,ok=True,cwd=None):
    r=sp.run(a,input=inp,text=True,stdout=sp.PIPE,stderr=sp.PIPE,env=E,cwd=cwd)
    if ok and r.returncode: raise SystemExit(f'{img}: command failed: {a[0:3]} {r.stderr[-600:]}')
    return r
TH=datetime.now(timezone.utc).replace(tzinfo=None)+timedelta(hours=7);D0=TH.replace(hour=0,minute=0,second=0,microsecond=0)
ds=lambda d:d.strftime('%Y-%m-%d');q=lambda v:'NULL' if v is None else "'%s'"%v if not isinstance(v,(int,float)) else str(v)
T={k:[] for k in 'ovst ovstdr optriage oapp q4u_queue ipt lbbk xryrqt xryrgt prsc prscpoint rcpt dt dtdx'.split()}
exp={p:Counter() for p in('today','week')};CL=['10100','20100','Z0200','40100','c0100','99999'];vn=0
def add(t,p):
    global vn;vn+=1;v=vn;c=R.choice(CL);st=R.choice([0,0,1,1,1,2,3,4,None]);e=exp[p];day=ds(t)
    T['ovst'].append((v,v+5000,t,c,st,'นายสมมติ ทดสอบ'));e['all']+=1;e['alld'+day]+=1;e[f'allh{t.hour}']+=1;e['dn'+day]+=1;e[c]+=1;e[f'{c}d{day}']+=1;e[f'{c}h{t.hour}']+=1;e['h%d'%t.hour]+=1;e[{'10100':'OPD','20100':'ER'}.get(c,'OTHER')+str(st or 0)]+=1
    if c=='20100':
        lv=R.choice(['1','2','3','4','5',None]);k={'1':'1-2','2':'1-2',None:'-'}.get(lv,lv)
        if lv: T['optriage'].append((v,lv))
        m=R.choice([0,5,6,15,16,90,None,-3]);b=3 if m is None or m<0 else 0 if m<=5 else 1 if m<=15 else 2;e[f'er{k}{b}']+=1
        if m is not None:
            T['ovstdr'].append((v,'1234',t.replace(second=0)+timedelta(minutes=m)));
            if m>=0: T['ovstdr'].append((v,'1234',t.replace(second=0)+timedelta(minutes=m+3)))
            T['ovstdr'].append((v,'12345',t.replace(second=0)-timedelta(minutes=9)))
    a=R.random()
    if a<.3: T['oapp'].append((v+5000,ds(t-timedelta(days=30)),day));T['oapp'].append((v+5000,ds(t-timedelta(days=9)),day));e['ap']+=1;e['ap'+day]+=1
    elif a<.4: T['oapp'].append((v+5000,day,day))
    if R.random()<.5:
        for _ in range(2):
            ok=R.choice([0,1]);T['lbbk'].append((v,len(T['lbbk'])+1,R.choice([930,1415]) if ok else R.choice([0,1399,None])));e['lr']+=1;e['lt']+=ok
        e['lv']+=1
    if R.random()<.3: T['xryrqt'].append((v,));ok=R.choice([0,1]);T['xryrgt'].append((v,1010 if ok else 0));e['xv']+=1;e['it']+=ok
    if R.random()<.6:
        ok=R.choice([0,1]);n=len(T['prsc'])+1;T['prsc'].append((v,n));e['rv']+=1;e['rt']+=ok
        if ok: T['prscpoint']+=[(n,t),(n,t)]
    if R.random()<.4: ok=R.choice([0,1]);T['rcpt'].append((v,'0905' if ok else ''));e['cv']+=1;e['ct']+=ok
    if c=='40100' and R.random()<.8:
        dn=len(T['dt'])+1;T['dt'].append((v,dn));z=[R.choice([0,945]) for _ in range(2)];e['dr']+=2;e['dt']+=any(z)
        for x in z: T['dtdx'].append((len(T['dtdx'])+1,dn,x))
    if c=='10100':
        s=R.choice([None,599,600,1799,1800,3599,3600,-5,'cancel']);T['q4u_queue'].append((45,t,None if s in(None,'cancel') else t+timedelta(seconds=s),'Y' if s=='cancel' else 'N',None));T['q4u_queue'].append((3,t,None,'N',None))
        if s!='cancel' and s!=-5: e['w%d'%(4 if s is None else 0 if s<600 else 1 if s<1800 else 2 if s<3600 else 3)]+=1
for i in range(1,8):
    for _ in range(45): add(D0-timedelta(days=i)+timedelta(seconds=R.randrange(86400)),'week')
add(D0-timedelta(days=7),'week');add(D0-timedelta(seconds=1),'week');add(D0,'today')
for _ in range(60): add(D0+timedelta(seconds=R.randrange(max(1,int((TH-D0).total_seconds())-120))),'today')
add(D0-timedelta(days=8),'today') if False else None
old=D0-timedelta(days=7,seconds=1);T['ovst'].append((999999,1,old,'10100',1,'x')) # นอกช่วง ต้องไม่ถูกนับ
N=lambda n:ds(D0+timedelta(days=n))
# (หอ, รับ, จำหน่าย)
T['ipt']=[('02',N(-3),None)]*5+[('02',N(-3),N(0))]*2+[('03',N(0),None)]*3+[('01',N(-20),N(-2))]+[('',N(-90),None)]*4+[(None,N(-2),None)]+[('09',N(-5),'0000-00-00')]
DDL="""CREATE DATABASE hisim CHARACTER SET tis620;USE hisim;SET sql_mode='';
CREATE TABLE ovst(vn int primary key,hn int,vstdttm datetime,cln varchar(5),ovstost int,pname varchar(80),key(vstdttm),key(hn));
CREATE TABLE ovstdr(id int primary key auto_increment,vn int,dct varchar(5),srvdttm datetime,key(vn));CREATE TABLE optriage(vn int,triage varchar(1),key(vn));
CREATE TABLE oapp(hn int,vstdate date,fudate date,key(hn));CREATE TABLE q4u_queue(service_point_id int,date_create datetime,datestart datetime,is_cancel char(1),cancelled_at datetime,key(date_create));
CREATE TABLE ipt(ward varchar(2),rgtdate date,dchdate date);CREATE TABLE lbbk(vn int,ln int,approvetime int,key(vn));CREATE TABLE xryrqt(vn int,key(vn));CREATE TABLE xryrgt(vn int,xrytime int,key(vn));
CREATE TABLE prsc(vn int,prscno int,key(vn),key(prscno));CREATE TABLE prscpoint(prscno int,prtdttm datetime,key(prscno));CREATE TABLE rcpt(vn int,rcpttime varchar(4),key(vn));CREATE TABLE dt(vn int,dn int,key(vn));CREATE TABLE dtdx(id int primary key,dn int,dtxtime int,key(dn));
SET NAMES utf8mb4;"""
COL={'ovstdr':'(vn,dct,srvdttm)'}
sql=DDL+''.join(f"INSERT INTO {t}{COL.get(t,'')} VALUES"+','.join('('+','.join(q(x) for x in r)+')' for r in rows)+';' for t,rows in T.items())
user=(PKG/'sql/create-user.sql').read_text().replace('<DB>','hisim').replace('<APP_IP>','%').replace('<PASSWORD>',ro)
sql+=user+f"CREATE USER 'writer'@'%' IDENTIFIED BY '{rw}';GRANT SELECT,INSERT ON hisim.* TO 'writer'@'%';"
# Docker Desktop มีชื่อ host.docker.internal ส่วน Docker บน Linux ไม่มี จึงใช้ IP ของ bridge ซึ่งเข้าถึงได้เฉพาะในเครื่อง
HOST,BIND=('host.docker.internal','127.0.0.1') if sys.platform!='linux' else (run('docker','network','inspect','bridge','-f','{{(index .IPAM.Config 0).Gateway}}').stdout.strip(),)*2
db=run('docker','run','-d','--name','nyft-'+tag,'-p',BIND+'::3306','-e','MYSQL_ROOT_PASSWORD',img).stdout.strip();tmp=pathlib.Path(tempfile.mkdtemp(prefix='nyft'))
app=tmp/'app';P='nyft'+tag
cli=lambda s,u='root',pw=root,ok=True:run('docker','exec','-e','MYSQL_PWD='+pw,'-i',db,'mysql','--default-character-set=utf8mb4','-h127.0.0.1','-u'+u,'-NB',inp=s,ok=ok)
dc=lambda *a,ok=True:run('docker','compose','-p',P,*a,cwd=app,ok=ok)
done=[]
def ok(c,name,info=''):
    if not c: raise AssertionError(f'{img}: {name} {info}')
    done.append(name)
try:
    for _ in range(240):
        if cli('SELECT 1',ok=False).returncode==0: break
        time.sleep(.5)
    cli(sql);port=run('docker','port',db,'3306').stdout.strip().split(':')[-1]
    shutil.copytree(PKG,app,ignore=shutil.ignore_patterns('node_modules','.env'))
    y=app/'docker-compose.yml';y.write_text(y.read_text().replace('nyflow-insight:1.1-scan',os.environ.get('NYFLOW_TEST_IMAGE','nyflow-insight:1.1-scan')))
    import socket;s=socket.socket();s.bind(('127.0.0.1',0));web=s.getsockname()[1];s.close()
    def conf(user='nyflow_ro',pw=ro,host=HOST,key=True):
        (app/'.env').write_text(f"DB_HOST={host}\nDB_PORT={port}\nDB_NAME=hisim\nDB_USER={user}\nDB_PASSWORD='{pw}'\nDB_PUBLIC_KEY='{pub if key else ''}'\nVIEW_PASSWORD='{view}'\nWEB_PORT={web}\nWARDS='02:Ward1:40,03:Ward2:40,01:ห้องคลอด LR:'\n")
    def get(path,pw=view,raw=False):
        r=urllib.request.Request(f'http://127.0.0.1:{web}{path}',headers={'Authorization':'Basic '+base64.b64encode(f'nyflow:{pw}'.encode()).decode()} if pw else {})
        b=urllib.request.urlopen(r,timeout=10).read().decode();return b if raw else json.loads(b)
    def up(want):
        dc('up','-d','--no-build','--force-recreate')
        for _ in range(120):
            try:
                h=get('/health',None)
                if h['data']!='starting' and want(get('/api/data')): return get('/api/data')
            except (OSError,ValueError): pass
            time.sleep(.5)
        raise AssertionError(f'{img}: timeout '+dc('logs','--no-color').stdout[-800:])
    pub=''
    if '8.0' in img:
        conf(key=False);d=up(lambda d:d['status']['error']);ok(d['status']['error']=='key' and not d['today'],'mysql8 key required')
        pub=cli("SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'").stdout.split('\t',1)[1].replace('\\n','').strip()
    conf();d=up(lambda d:d['status']['fetchedAt'] and not d['status']['error'])
    # ตัวเลขต้องตรงกับที่คำนวณอิสระใน Python
    m=lambda v:-1 if 0<v<5 else v
    # ช่องที่แสดงต้องตรงค่าจริง, -1 คือ 1-4 เสมอ, -2 คือ 5 ขึ้นไป
    class H(list):
        def __eq__(s,x): return len(s)==len(x) and all(m(t)==v if v!=-2 else t>=5 for t,v in zip(s,x))
    ok(H([9,3,7])==[9,-1,-2] and not H([9,3])==[9,3] and not H([9,3])==[9,-2] and not H([9])==[8],'cell check')
    for p in('today','week'):
        e,r=exp[p],d[p];c={x['id']:x for x in r['clin']}
        ok(r['missing']==[] and r['balanced'],p+' complete',r['missing'])
        for k,i in[('all','all'),('10100','10100'),('20100','20100'),('Z0200','z0200'),('40100','40100'),('c0100','c0100'),('99999','other')]:
            x=c[i];ok(H([e[k]])==[x['n']] and H([e[f'{k}d{y}'] for y in r['days']])==x['day'] and H([e[f'{k}h{h}'] for h in range(24)])==x['hr'],p+' clinic '+i,x)
        ok(c['all']['n']==e['all'],p+' total shown')
        for g in('OPD','ER','OTHER'): ok(H([e[f'{g}{s}'] for s in(1,4,3,0,2)])==r['out'][g],p+' outcome '+g,r['out'][g])
        ok(H([e[f'w{i}'] for i in range(5)])==r['wait'] and H([sum(e[f'w{i}'] for i in range(5))])==[r['total']['wait']],p+' wait',r['wait'])
        for k,x in zip(('1-2','3','4','5','-'),r['er']): b=[e[f'er{k}{b}'] for b in range(4)];ok(x[0]==k and H([sum(b),*b])==x[1:],p+' er '+k,x)
        z=[sum(e[f'er{k}{b}'] for k in('1-2','3','4','5','-') for b in w) for w in((0,1),(2,3))];ok(len(r['er'])==5 and H(z)==r['er15'],p+' er15',r['er15'])
        ok(H([e['ap']])==[r['total']['appt']] and len(r['appt'])==len(r['days']) and all(H([e['dn'+y],e['ap'+y],e['dn'+y]-e['ap'+y]])==x for y,x in zip(r['days'],r['appt'])),p+' appt',r['appt'])
        for k,w in dict(lab=('lv','lr','lt'),xr=('xv','xv',None),img=('xv','xv','it'),rx=('rv','rv','rt'),cash=('cv','cv','ct'),dent=('40100','dr','dt')).items():
            ok(H([e[x] if x else 0 for x in w])==[r[k][z] for z in 'vrt'],f'{p} {k}',(r[k],[e[x] for x in w if x]))
    ok(d['today']['ward']=={'used':-2,'rows':[['Ward1',5,40,-2,-1],['Ward2',-1,40,-1,0],['ห้องคลอด LR',0,None,0,0]],'none':5,'noneOld':-1,'other':-1},'today ward',d['today']['ward'])
    ok(d['week']['ward']=={'used':7,'rows':[['Ward1',7,40,7,0],['Ward2',0,40,0,0],['ห้องคลอด LR',0,None,0,-1]],'none':5,'noneOld':-1,'other':-1},'week ward',d['week']['ward'])
    ok('สมมติ' not in json.dumps(d,ensure_ascii=False) and not re.search(r'"(hn|vn|an)"',json.dumps(d)),'no personal data')
    for path,pw,code in[('/',None,401),('/api/data','wrong',401),('/../server.mjs',view,404),('/.env',view,404)]:
        try: get(path,pw,True);c=200
        except urllib.error.HTTPError as x: c=x.code
        ok(c==code,f'http {path} {code}',c)
    ok('ERROR 1143' in cli('SELECT pname FROM hisim.ovst LIMIT 1','nyflow_ro',ro,False).stderr,'account cannot read names')
    ok(cli("UPDATE hisim.ovst SET cln='x'",'nyflow_ro',ro,False).returncode!=0,'account cannot write')
    r=dc('run','--rm','--no-deps','nyflow','--check',d['week']['from'],d['week']['until']).stdout
    ok(f"รับบริการทั้งหมด: {exp['week']['all']}\n" in r and 'ยอดกระทบกัน: ตรง' in r,'check command',r)
    if '--keep-for-browser' in sys.argv:
        (tmp/'b.json').write_text(json.dumps({'url':f'http://127.0.0.1:{web}/','pw':view,'all':[f"{exp['today']['all']:,}",f"{exp['week']['all']:,}"]}))
        pw=os.environ.get('PLAYWRIGHT_CORE','playwright-core')
        x=run('node',str(pathlib.Path(__file__).parent/'browser.cjs'),pw,str(tmp/'b.json'));print(x.stdout,end='');ok('PASS' in x.stdout,'browser')
    # ตารางหายไป 1 ตาราง: ส่วนอื่นยังใช้ได้
    cli('RENAME TABLE hisim.q4u_queue TO hisim.q4u_off');d=up(lambda d:d['today']['missing']);ok(d['today']['missing']==['wait'] and d['today']['rx'] and not d['status']['error'],'one table missing');cli('RENAME TABLE hisim.q4u_off TO hisim.q4u_queue')
    # บัญชีเขียนได้: ไม่ดึง แต่คงยอดเดิมพร้อมเตือน
    before=d['status']['fetchedAt'];conf('writer',rw);d=up(lambda d:d['status']['error']);ok(d['status']['error']=='writable' and d['status']['fetchedAt']==before and d['today'],'writable account refused, old data kept')
    ok('INSERT' in dc('run','--rm','--no-deps','nyflow','--check','2026-12-07','2026-12-13',ok=False).stderr,'check names extra privilege')
    conf(pw='wrong');d=up(lambda d:d['status']['error']);ok(d['status']['error']=='login','bad password')
    # ข้อมูลหยุดเดิน
    cli("UPDATE hisim.ovst SET vstdttm=vstdttm-INTERVAL 3 DAY;UPDATE hisim.ovstdr SET srvdttm=srvdttm-INTERVAL 3 DAY");conf();d=up(lambda d:not d['status']['error'] and d['status']['stale']);ok(d['status']['latest'] is None,'stale database flagged')
    run('docker','stop','-t','5',db);d=up(lambda d:d['status']['error']);ok(d['status']['error']=='network' and d['today'],'database down, old data kept')
    lg=dc('logs','--no-color').stdout;ok(not any(x in lg for x in(ro,rw,view,'สมมติ')),'no secrets in log')
    print(img,'PASS',len(done),'checks')
finally:
    if app.exists(): dc('down','-v',ok=False)
    run('docker','rm','-fv',db,ok=False);shutil.rmtree(tmp,ignore_errors=True)
