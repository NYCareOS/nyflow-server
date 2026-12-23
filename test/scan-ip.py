"""IP ของกล่องเปลี่ยนจนไม่ตรงกับ .env แล้ว IT แก้ให้ตรง: สแกนต้องไม่หายและไม่ซ้ำ
python3 test/scan-ip.py <เลขวงเครือข่าย 1-250> [git ref ที่จะทดสอบแทนโค้ดปัจจุบัน]  ใช้เลขสมมติทั้งหมด"""
import json,pathlib,secrets,shutil,subprocess as sp,sys,tempfile,time
sub=int(sys.argv[1]);ref=sys.argv[2] if len(sys.argv)>2 else None;ROOT=pathlib.Path(__file__).resolve().parent.parent
P='nyip-'+secrets.token_hex(3);NET=P+'-net';S=P+'-srv';C=P+'-box';IMG=P+':t';ip=lambda n:f'10.215.{sub}.{n}';key=secrets.token_hex(12);tmp=pathlib.Path(tempfile.mkdtemp())
def d(*a,ok=True):
    r=sp.run(['docker',*a],text=True,stdout=sp.PIPE,stderr=sp.STDOUT)
    if ok and r.returncode: raise SystemExit(f'docker {a[:3]}: {r.stdout[-400:]}')
    return r.stdout.strip()
def server(allowed):
    d('rm','-f',S,ok=False);env=dict(DB_HOST=ip(250),DB_NAME='x',DB_USER='a',DB_PASSWORD='x',VIEW_PASSWORD=secrets.token_hex(8),SCAN_DB_USER='b',SCAN_DB_PASSWORD='x',RX_SCANNER_KEY=key,RX_ALLOWED_IP=ip(allowed))
    d('run','-d','--name',S,'--network',NET,'--ip',ip(10),'-v',P+'-data:/data',*sum([['-e',f'{k}={v}'] for k,v in env.items()],[]),IMG)
    for _ in range(100):
        if '"scan"' in d('exec',S,'wget','-qO-','http://127.0.0.1:8080/health',ok=False): return
        time.sleep(.1)
    raise SystemExit(d('logs',S))
try:
    src=ROOT/'nyflow-insight'
    if ref:
        paths=sp.check_output(['git','-C',str(ROOT),'ls-tree','--name-only',ref],text=True).splitlines()
        module='nyflow-insight' if 'nyflow-insight' in paths else 'NYFlow-Server'
        archive=sp.check_output(['git','-C',str(ROOT),'archive',ref,module])
        sp.run(['tar','x','-C',str(tmp)],input=archive,check=True)
        src=tmp/module
    d('build','-q','-t',IMG,str(src));d('network','create','--subnet',f'10.215.{sub}.0/24',NET)
    server(21) # .env ยังเป็น IP เดิม แต่กล่องได้ IP ใหม่ .29
    d('run','-d','--name',C,'--network',NET,'--ip',ip(29),'-v',f'{ROOT}/test/box-sim.mjs:/b.mjs:ro','-e',f'URL_=http://{ip(10)}:8090','-e','KEY='+key,'-e','FIRST=101000','-e','COUNT=20','-e','EVERY=300','node:22-alpine','node','/b.mjs')
    time.sleep(12);log=d('logs',S);server(29);t=time.time() # IT แก้ .env แล้วเริ่มใหม่ กล่องยังเปิดอยู่
    while d('inspect','-f','{{.State.Running}}',C)=='true' and time.time()-t<40: time.sleep(.5)
    r=json.loads(d('logs',C).splitlines()[-1]);q=[x['hn'] for x in json.loads(d('exec',S,'cat','/data/scan-queue.json'))['pending']] if r['acked'] else []
    print(ref or 'โค้ดปัจจุบัน',r,f'เข้า {len(q)}/20')
    assert r['dropped']==0 and sorted(q)==[str(101000+i) for i in range(20)],'สแกนหายหรือซ้ำ'
    assert '"scan_ip_rejected"' in log and ip(29) in log and key not in log and '1010' not in log,'log ต้องบอก IP ใหม่ โดยไม่มีรหัสหรือเลขที่สแกน'
    print('PASS')
finally:
    d('rm','-f',C,S,ok=False);d('volume','rm','-f',P+'-data',ok=False);d('network','rm',NET,ok=False);d('rmi',IMG,ok=False);shutil.rmtree(tmp,ignore_errors=True)
