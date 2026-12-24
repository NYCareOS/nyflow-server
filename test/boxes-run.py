"""จำลอง 3 กล่องใน Docker ด้วยเลขสมมติ: python3 test/boxes-run.py <เลขวงเครือข่าย 1-250> <old|new>  (คนละเลขวง รันพร้อมกันได้)
ปิด/เปิดกล่อง, ตัดไฟเซิร์ฟเวอร์กลางคัน, IP เปลี่ยน, รหัสหลุด, เปลี่ยนเครื่อง แล้วเทียบกับวิธี .env เดิม (โค้ด v1.0.4) รวมห้องยาดูอย่างเดียวและเตือนกล่องเงียบ 2 นาที"""
import base64,json,re,pathlib,secrets,subprocess as sp,sys,tempfile,time,urllib.error,urllib.request,shutil
sub=int(sys.argv[1]);part=sys.argv[2];assert part in('old','new');ROOT=pathlib.Path(__file__).resolve().parent.parent;tag=secrets.token_hex(3);P='nybox-'+tag;NET=P+'-net';ip=lambda n:f'10.214.{sub}.{n}'
NEW,OLD=P+':new',P+':old';made=[];n=0;tmp=pathlib.Path(tempfile.mkdtemp());pw=secrets.token_hex(12)
def d(*a,ok=True):
    r=sp.run(['docker',*a],text=True,stdout=sp.PIPE,stderr=sp.PIPE)
    if ok and r.returncode: raise SystemExit(f'docker {a[:4]}: {r.stderr[-400:]}')
    return r.stdout.strip()
def ok(c,name,info=''):
    global n
    if not c: raise AssertionError(f'{name} {info}')
    n+=1;print('ok ',name,info,flush=True)
def server(img,env,name):
    d('run','-d','--name',name,'--network',NET,'--ip',ip(10),'-p','127.0.0.1::8080','-v',P+'-data:/data',*sum([['-e',f'{k}={v}'] for k,v in dict(DB_HOST=ip(250),DB_NAME='x',DB_USER='a',DB_PASSWORD='x',VIEW_PASSWORD=secrets.token_hex(8),SCAN_DB_USER='b',SCAN_DB_PASSWORD='x',**env).items()],[]),img);made.append(name)
def ready(name):
    for _ in range(100):
        if d('exec',name,'wget','-qO-','http://127.0.0.1:8080/health',ok=False): return
        time.sleep(.1)
    raise SystemExit(d('logs',name))
def box(name,n_,key,first,count,every):
    c=P+name;d('run','-d','--name',c,'--network',NET,'--ip',ip(n_),'-v',f'{ROOT}/test/box-sim.mjs:/b.mjs:ro','-e',f'URL_=http://{ip(10)}:8090','-e','KEY='+key,'-e',f'FIRST={first}','-e',f'COUNT={count}','-e',f'EVERY={every}','node:22-alpine','node','/b.mjs');made.append(c);return c
def result(c): d('wait',c);return json.loads(d('logs',c).splitlines()[-1])
def api(body=None,user='it'):
    port=d('port',S,'8080').splitlines()[0]
    r=urllib.request.Request(f'http://{port}/api/boxes',data=json.dumps(body).encode() if body else None,headers={'Authorization':'Basic '+base64.b64encode(f'{user}:{pw}{user}'.encode()).decode(),'X-NYFlow-Boxes':'1'})
    return json.load(urllib.request.urlopen(r,timeout=5))
def until(f,sec,name):
    t=time.time()
    while time.time()-t<sec:
        try:
            if f(): return time.time()-t
        except OSError: pass
        time.sleep(.3)
    raise AssertionError(name)
queue=lambda:[x['hn'] for x in json.loads(d('exec',S,'cat','/data/scan-queue.json'))['pending']]
B=lambda i:next(b for b in api()['boxes'] if b['id']==i)
try:
    (tmp/'old').mkdir();sp.run(f'git -C "{ROOT}" archive v1.0.4 NYFlow-Server | tar x -C "{tmp}/old"',shell=True,check=True)
    d('build','-q','-t',*((NEW,str(ROOT/'nyflow-insight')) if part=='new' else (OLD,str(tmp/'old'/'NYFlow-Server'))));d('network','create','--subnet',f'10.214.{sub}.0/24',NET)
    # ---- แบบเดิม: .env ----
    if part=='old':
        k1,k2=secrets.token_hex(12),secrets.token_hex(12);old=lambda k,ips:dict(RX_SCANNER_KEY=k,RX_ALLOWED_IP=','.join(map(ip,ips)))
        S=P+'-old';server(OLD,old(k1,[21,22]),S);ready(S)
        r=result(box('o9',29,k1,900,5,100));ok(r['dropped']==5,'[เดิม] กล่องที่ IP ไม่อยู่ใน .env: ได้ 403 และสแกนหายทั้งหมด',r['codes'])
        a,b=box('o1',21,k1,1000,25,1000),box('o2',22,k1,2000,25,1000);time.sleep(5);t=time.time();d('rm','-f',S);server(OLD,old(k2,[21,22]),S);ready(S);down=time.time()-t;time.sleep(8)
        codes=[d('inspect','-f','{{.State.Running}}',c) for c in(a,b)];ok(True,f'[เดิม] เปลี่ยนรหัส: ตัวรับหยุด {down:.1f} วิ');time.sleep(22)
        ok(all(d('inspect','-f','{{.State.Running}}',c)=='true' for c in(a,b)) and len(queue())<50,'[เดิม] เปลี่ยนรหัสกล่องเดียว อีกกล่องในห้องส่งไม่ได้ด้วยจนใส่รหัสใหม่ทั้งคู่',f'เข้า {len(queue())}/50')
        d('rm','-f',a,b,S);d('volume','rm','-f',P+'-data')
    # ---- ต้นแบบ: ทะเบียนกล่อง ----
    if part=='new':
        S=P+'-new';server(NEW,dict(SCAN_ADMINS=f'it:{pw}it,it2:{pw}it2',SCAN_VIEWERS=f'rx:{pw}rx'),S);ready(S)
        add=lambda i,s:api(dict(action='add',name=f'ช่องจ่ายยา {i}',room='pharmacy',ip=ip(20+i),screens=[ip(s)]));b1,b2,b3=add(1,31),add(2,32),add(3,32)
        try: api(user='bad');ok(False,'รหัสผิดต้องเข้าไม่ได้')
        except urllib.error.HTTPError as e: ok(e.code==401,'รหัสผู้ดูแลผิดเข้าไม่ได้')
        port=d('port',S,'8080').splitlines()[0];H={'Authorization':'Basic '+base64.b64encode(f'it:{pw}it'.encode()).decode()}
        page=lambda u:urllib.request.urlopen(urllib.request.Request(f'http://{port}{u}',headers=H),timeout=5).read().decode()
        refs=re.findall(r'(?:href|src)="(/[^"]+\.(?:css|js))"',page('/boxes'));ok(len(refs)==3 and all(page(u) for u in refs),'หน้าเว็บเปิดครบทุกไฟล์ด้วยรหัสผู้ดูแลอย่างเดียว',refs)
        v=api(user='rx');ok(not v['admin'] and len(v['boxes'])==3 and not {'audit','strangers','envIps'}&set(v),'ห้องยาเห็นสถานะกล่องครบ แต่ไม่เห็นประวัติ')
        codes=[]
        for x in(dict(action='add',name='x',room='er',ip=ip(77),screens=[]),*[dict(action=a,id=b1['id']) for a in('edit','off','on','replace','remove')]):
            try: api(x,'rx');codes.append(200)
            except urllib.error.HTTPError as e: codes.append(e.code)
        ok(codes==[403]*6 and len(api()['boxes'])==3 and len(api()['audit'])==3,'ห้องยาสั่งแก้ผ่านระบบโดยตรงไม่ได้ทั้ง 6 คำสั่ง',codes)
        c1,c2,c3=box('n1',21,b1['key'],101000,70,1000),box('n2',22,b2['key'],102000,70,1000),box('n3',23,b3['key'],103000,40,2000)
        until(lambda:all(b['scanAt'] and b['up'] for b in api()['boxes']),40,'3 กล่องต้องขึ้นใช้งาน');ok(True,'3 กล่องส่งพร้อมกันและขึ้นว่าใช้งานได้')
        api(dict(action='off',id=b2['id']));n1=sum(h.startswith('101') for h in queue());t2=sum(h.startswith('102') for h in queue());time.sleep(6)
        q=queue();ok(sum(h.startswith('101') for h in q)>=n1+4 and sum(h.startswith('102') for h in q)==t2,'ปิดกล่อง 2 ระหว่างยิง: กล่อง 2 หยุด กล่อง 1 ส่งต่อ');api(dict(action='on',id=b2['id']))
        d('kill',S);time.sleep(3);d('start',S);ready(S);ok(len(api()['boxes'])==3,'ตัดไฟเซิร์ฟเวอร์กลางคัน เปิดใหม่แล้วทะเบียนยังครบ')
        b4=add(4,33);idle=lambda:(d('run','-d','--name',P+'q','--network',NET,'--ip',ip(24+1),'node:22-alpine','sleep','600'),made.append(P+'q'))
        api(dict(action='edit',id=b4['id'],ip=ip(25)));idle();until(lambda:B(b4['id'])['up'],40,'กล่อง 4 ต้องตอบ');d('rm','-f',P+'q');cut=time.time()
        th=box('nx',40,b1['key'],109000,1,100);until(lambda:B(b1['id'])['clash'],15,'ต้องเห็นรหัสหลุด');until(lambda:B(b1['id'])['up'],35,'กล่องเดิมต้องยังตอบ')
        ok(not any(h.startswith('109') for h in queue()),'รหัสหลุดไปเครื่องอื่น: ถูกปฏิเสธ และหน้าเว็บแสดง IP แปลกขณะที่กล่องเดิมยังตอบ');d('rm','-f',th)
        d('network','disconnect',NET,c3);d('network','connect','--ip',ip(29),NET,c3)
        s=until(lambda:(lambda x:x['clash'] and x['clash']['ip']==ip(29) and x['up'] is False)(B(b3['id'])),60,'ต้องเห็น IP ใหม่');api(dict(action='edit',id=b3['id'],ip=ip(29)));ok(True,f'กล่อง 3 เปลี่ยน IP เอง: หน้าเว็บบอก IP ใหม่ใน {s:.0f} วิ กดรับแล้วใช้ต่อ')
        want={str(b+i) for b,c in((101000,70),(102000,70),(103000,40)) for i in range(c)};rs=[result(c) for c in(c1,c2,c3)];q=queue()
        ok(all(r['acked']==r['fired'] and not r['dropped'] and not r['full'] for r in rs),'ทุกกล่องส่งครบ ไม่มีรายการถูกทิ้ง',[r['codes'] for r in rs])
        ok(len(q)==len(set(q))==180 and set(q)==want,'ยิง 180 รายการ เข้า 180 ไม่หาย ไม่ซ้ำ')
        t=time.time();new=api(dict(action='replace',id=b1['id'],ip=ip(24)),'it2');r=result(box('n4',24,new['key'],104000,1,10));ok(r['acked']==1,f'เปลี่ยนเครื่องช่อง 1: ฝั่งระบบใช้ {time.time()-t:.1f} วิ (ไม่รวมคนพิมพ์รหัสในกล่อง)')
        o=box('n5',21,b1['key'],105000,1,10);time.sleep(3);ok('105000' not in queue(),'กล่องเก่าของช่อง 1 ใช้ไม่ได้แล้ว')
        scr=lambda x:json.loads(d('run','--rm','--network',NET,'--ip',ip(x),'node:22-alpine','wget','-qO-',f'http://{ip(10)}:8090/api/notify?since=0'))
        e1,e2=scr(31),scr(32);i=lambda e:{x['id'] for x in e['events']};ok(i(e1) and i(e2) and not i(e1)&i(e2),'ป้ายแยกจอ: จอช่อง 1 กับจอช่อง 2-3 ไม่ปนกัน')
        ok([a['who'] for a in api()['audit']][0]=='it2' and not any(k in d('logs',S)+d('exec',S,'cat','/data/scan-boxes.json') for k in(b1['key'],new['key'],pw)),'ประวัติบอกผู้แก้ และไม่มีรหัสจริงใน log หรือไฟล์')
        ev=lambda e:sum(f'"event":"{e}"' in l and 'ช่องจ่ายยา 4' in l for l in d('logs',S).splitlines())
        until(lambda:ev('box_silent'),170,'ต้องเตือนกล่องเงียบ');q=time.time()-cut;b=B(b4['id'])
        ok(b['silent'] and ev('box_silent')==1 and next(x for x in api(user='rx')['boxes'] if x['id']==b4['id'])['silent'],'กล่อง 4 ดับ: ครบ 2 นาทีขึ้นเตือนทั้งหน้าของ IT และห้องยา log ครั้งเดียว',f'เห็นภายใน {q:.0f} วิ')
        idle();s=until(lambda:not B(b4['id'])['silent'],45,'ต้องหายเตือน');ok(ev('box_back')==1,f'กล่อง 4 กลับมา: หายเตือนใน {s:.0f} วิ')
    print('PASS',part,n)
finally:
    for c in made: d('rm','-f',c,ok=False)
    d('volume','rm','-f',P+'-data',ok=False);d('network','rm',NET,ok=False);d('rmi',NEW,OLD,ok=False);shutil.rmtree(tmp,ignore_errors=True)
