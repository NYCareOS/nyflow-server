#!/bin/sh
# โปรเซสจริง นาฬิกาจริง: เปิดเครื่องช่วยส่ง + Notify, ฆ่า Notify, ดูว่าปลายทางปลอมได้ข้อความจากเครื่องช่วยส่ง (เงียบ 6 วินาทีแทน 10 นาที)
cd "$(dirname "$0")/.." || exit 1
T=$(mktemp -d); TOK=synthetic-token-0123456789abcdef
node -e 'const h=require("http"),fs=require("fs");h.createServer((q,s)=>{let b="";q.on("data",c=>b+=c).on("end",()=>{const m=JSON.parse(b).messages[0];fs.appendFileSync(process.argv[1]+"/line",new Date().toISOString().slice(11,19)+" "+(m.text||m.altText||"").split("\n").slice(0,2).join(" | ")+"\n");s.setHeader("content-type","application/json");s.end("{\"message_code\":200}")})}).listen(18971,"127.0.0.1")' "$T" & M=$!
# Insight ปลอม: เตียงใช้น้อย ไม่มีเหตุเตือน มีไว้ให้ Notify อ่านสำเร็จจึงส่งสัญญาณ
node -e 'const h=require("http");h.createServer((q,s)=>{const t=new Date(Date.now()+7*36e5).toISOString().slice(0,16).replace("T"," ");s.setHeader("content-type","application/json");s.end(JSON.stringify(q.url.startsWith("/health")?{data:"ok",fetchedAt:t}:{status:{fetchedAt:t},today:{rounded:true,balanced:true,missing:[],clin:[],ward:{used:40,rows:[["A",40,80,0,0]]}}}))}).listen(18979,"127.0.0.1")' & I=$!
RELAY_HOST=127.0.0.1 RELAY_PORT=18972 RELAY_TOKEN=$TOK RELAY_DRY_RUN=false RELAY_ALLOW_LOCAL_MOPH=true MOPH_NOTIFY_URL=http://127.0.0.1:18971/ RELAY_STATE_FILE=$T/s RELAY_ENV_FILE=$T/none RELAY_WATCH_REF=sandbox:it-ops MOPH_CLIENT_KEY_SANDBOX_IT_OPS=a MOPH_SECRET_KEY_SANDBOX_IT_OPS=b node --input-type=module -e 'const {createRelay,readConfig}=await import(process.cwd()+"/../nyflow-relay/relay.mjs");const c={...readConfig(),watchSilentMs:6000};createRelay(c).listen(c.port,c.host)' >"$T/relay" & R=$!
start() { env -u DATABASE_URL NOTIFY_PORT=18973 NYFLOW_SERVER_URL=http://127.0.0.1:18979 SANDBOX_WEBHOOK_URL=http://127.0.0.1:18972/send SANDBOX_WEBHOOK_TOKEN=$TOK SANDBOX_ALLOW_LOCAL_HTTP=true NOTIFY_COLLECT_MS=500 NOTIFY_WORKER_MS=500 node --import tsx src/main.ts >"$T/notify" 2>&1 & N=$!; }
sleep 1; start
WATCH_EVERY_MS=500 node proto/watch.mjs http://127.0.0.1:18973 http://127.0.0.1:18972 >"$T/watch" & W=$!
sleep 5; echo "ฆ่า Notify $(date -u +%H:%M:%S)"; kill -9 $N; sleep 10; start; sleep 4
echo "-- LINE ปลอมได้รับ"; cat "$T/line"; echo "-- จอเครื่องเฝ้า"; tr -d '\007' <"$T/watch"
kill $N $W $R $M $I; rm -rf "$T"
