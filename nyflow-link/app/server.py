"""NYCare Registration Link V1 - Server (Companion UI + REST/SSE API -> Postgres RPCs).
Runs inside Docker Compose; receives NFC card taps from the lightweight Windows ACR122U bridge.
"""
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse
import contextvars
import json
import os
import queue
import sys
import threading
import time
import uuid

import psycopg
import db
import er_beds
import er_period
import hiwin
import linkauth
import origin_api
import staff

DATABASE_URL = os.environ.get("DATABASE_URL", "")
BRIDGE_TOKEN = os.environ.get("BRIDGE_TOKEN", "")
AUTH = linkauth.LinkAuth(os.environ)
STAFF = staff.StaffAuth(os.environ, DATABASE_URL)
# The logged-in person for this request. Set only after the session is checked; every write below uses it as the actor.
request_staff_id = contextvars.ContextVar("request_staff_id", default=None)
DEMO_MODE = os.environ.get("DEMO_MODE", "false").lower() == "true"
DEFAULT_ACTOR_ID = os.environ.get("DEFAULT_ACTOR_ID", "00000000-0000-4000-8000-000000000001")
TRIAGE_ACTOR_ID = os.environ.get("TRIAGE_ACTOR_ID", "00000000-0000-4000-8000-000000000002")
CARDS_ACTOR_ID = os.environ.get("CARDS_ACTOR_ID", "00000000-0000-4000-8000-000000000003")
PORT = int(os.environ.get("PORT", "8787"))
ER_BEDS = er_beds.parse(os.environ.get("LINK_ER_BEDS"))  # empty = the triage page shows no bed buttons
ORIGIN_KEY = os.environ.get("INTERNAL_ORIGIN_KEY", "")  # Dashboard reads the "sent from" counts with this key
RETENTION_DAYS = int(os.environ.get("LINK_RETENTION_DAYS") or "90")  # 0 = ไม่ลบ
RETENTION_INTERVAL_SEC = 6 * 3600
RECENT_ER_MINUTES = 120
RECENT_ER_SYNC_SEC = 30  # อ่าน HiWin ไม่ถี่กว่านี้ แม้หลายเครื่องเปิดหน้าพร้อมกัน
_recent_er_lock = threading.Lock()
_recent_er_synced_at = 0.0


def er_recent_visits() -> dict:
    """ER visits opened lately that no card is bound to. Refreshes the HiWin cache at most every 30s."""
    global _recent_er_synced_at
    stale = False
    if hiwin.is_enabled():
        with _recent_er_lock:
            if time.monotonic() - _recent_er_synced_at >= RECENT_ER_SYNC_SEC:
                try:
                    by_hn = hiwin.lookup_recent_er_visits(RECENT_ER_MINUTES)
                    with db.connect(DATABASE_URL) as conn:
                        for hn, visits in by_hn.items():
                            hiwin.sync_visits_to_pg(conn, hn, visits)
                    _recent_er_synced_at = time.monotonic()
                except Exception as e:
                    print(f"[hiwin] recent ER lookup failed: {e}", flush=True)
                    stale = True
    res = db_rpc("select app.er_recent_unbound_visits(%s)", (RECENT_ER_MINUTES,))
    if isinstance(res, dict):
        res["zero_pii"] = hiwin.is_enabled()
        res["stale"] = stale
    return res

# Workstation-scoped SSE subscribers: {workstation_id: [Queue, ...]}
sub_lock = threading.Lock()
subscribers: dict[str, list[queue.Queue]] = {}
# The triage page subscribes separately so its taps never reach the registration page
triage_subscribers: dict[str, list[queue.Queue]] = {}
# The NFC card management page subscribes separately so new-card taps never trigger registration/triage
cards_subscribers: dict[str, list[queue.Queue]] = {}

# Which page is really in front on each workstation: {ws: {client_id: {view, visible, seen, activated, connected, q}}}
# Filled by each SSE connection and the page's /api/presence heartbeat; guarded by sub_lock.
presence: dict[str, dict[str, dict]] = {}
PRESENCE_STALE_S = 12  # a page that has not reported for this long is treated as not in front
SSE_PING_S = 5         # short ping so a closed browser connection is noticed within seconds


def front_page(ws: str) -> dict | None:
    """The page brought to front most recently, if any is in front now. Call with sub_lock held."""
    now = time.time()
    live = [p for p in presence.get(ws, {}).values() if p["visible"] and now - p["seen"] <= PRESENCE_STALE_S]
    return max(live, key=lambda p: p["activated"], default=None)


def tap_target(ws: str, view: str | None = None) -> dict | None:
    """The one page that gets this tap: the page in front, else the page used last. None = no page is open.

    A cards page that is not in front never takes a tap while another kind of page is open.
    view limits the choice to one kind of page (demo buttons).
    """
    with sub_lock:
        front = front_page(ws)
        if front and view in (None, front["view"]):
            return front
        pages = [p for p in presence.get(ws, {}).values() if view in (None, p["view"])]
        pages = [p for p in pages if p["view"] != "cards"] or pages
        return max(pages, key=lambda p: (p["activated"], p["view"] == "triage", p["connected"]), default=None)


def deliver(page: dict | None, event_type: str, payload: dict) -> None:
    if page:
        page["q"].put_nowait(sse_message(event_type, payload))


def presence_counts(ws: str) -> dict:
    with sub_lock:
        return {
            "cards": len(cards_subscribers.get(ws, [])),
            "triage": len(triage_subscribers.get(ws, [])),
            "registration": len(subscribers.get(ws, [])),
        }


# Last bridge heartbeat per workstation
bridge_lock = threading.Lock()
bridges: dict[str, dict] = {}


def sse_message(event_type: str, payload: dict) -> str:
    return f"event: {event_type}\ndata: {json.dumps(payload, ensure_ascii=False, default=str)}\n\n"


def broadcast(workstation_id: str, event_type: str, payload: dict, channel: dict | None = None) -> None:
    msg = sse_message(event_type, payload)
    with sub_lock:
        for q in list((subscribers if channel is None else channel).get(workstation_id, [])):
            try:
                q.put_nowait(msg)
            except Exception:
                pass


def broadcast_triage_update() -> None:
    """Every ER screen refreshes its list, whichever workstation saved the record."""
    with sub_lock:
        for queues in triage_subscribers.values():
            for q in queues:
                q.put_nowait(sse_message("triage_update", {}))


def broadcast_cards_update() -> None:
    """Every card-management screen refreshes its list when any workstation updates cards."""
    with sub_lock:
        for queues in cards_subscribers.values():
            for q in queues:
                try:
                    q.put_nowait(sse_message("cards_update", {}))
                except Exception:
                    pass


def db_rpc(sql: str, params: tuple, actor_id: str = DEFAULT_ACTOR_ID, guard=None):
    """guard = (sql, params) runs on the result before commit; if it answers ok=false nothing is saved."""
    with db.connect(DATABASE_URL, autocommit=False) as conn:
        with conn.cursor() as cur:
            cur.execute("select set_config('app.actor_id', %s, true)", (request_staff_id.get() or actor_id,))
            cur.execute(sql, params)
            row = cur.fetchone()
            if guard and row:
                cur.execute(guard[0], (json.dumps(row[0]), *guard[1]))
                row = cur.fetchone()
                if not row[0]["ok"]:
                    conn.rollback()
                    return row[0]
        conn.commit()
        return row[0] if row else None


def db_recent_events(limit: int = 10) -> list[dict]:
    with db.connect(DATABASE_URL, autocommit=True) as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                select e.created_at, e.event_type, e.encounter_id, e.old_value, e.new_value, e.note
                  from app.encounter_event e
                 order by e.created_at desc
                 limit %s
                """,
                (limit,),
            )
            cols = [d.name for d in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]


def db_error_code(e: Exception) -> str:
    """Safe text for the log: Postgres messages can quote a whole row, including HN and VN."""
    diag = getattr(e, "diag", None)
    return " ".join(x for x in (type(e).__name__, getattr(e, "sqlstate", None), getattr(diag, "constraint_name", None)) if x)


def db_error_text(e: Exception) -> str:
    """For the screen. A connection lost mid-save may have saved or not, so never say it did not."""
    return "การเชื่อมต่อฐานข้อมูลขาด จึงยังไม่ยืนยันว่าบันทึกสำเร็จ" if db.lost(e) else "ยังไม่ได้บันทึก ระบบฐานข้อมูลขัดข้อง"


def triage_rpc(sql: str, params: tuple, guard=None) -> dict:
    """Run a triage RPC; database details go to the server log, not to the screen."""
    try:
        return db_rpc(sql, params, TRIAGE_ACTOR_ID, guard)
    except (psycopg.errors.UndefinedFunction, psycopg.errors.UndefinedTable, psycopg.errors.UndefinedColumn):
        return {"ok": False, "outcome": "NOT_INSTALLED",
                "message": "ฐานข้อมูลยังไม่ได้ติดตั้งส่วนคัดกรอง (รัน ./update.sh)"}
    except psycopg.Error as e:
        print(f"[triage] database error: {db_error_code(e)}", flush=True)
        return {"ok": False, "outcome": "ERROR", "message": db_error_text(e)}


# Paths that take an ESI, and paths that act on a case picked from the list instead of a tapped card.
TRIAGE_ESI_PATHS = {"/api/triage/record", "/api/triage/record-no-card", "/api/triage/record-case"}
TRIAGE_CASE_PATHS = {"/api/triage/link-card", "/api/triage/record-case", "/api/triage/switch-card",
                     "/api/triage/depart-case", "/api/triage/undo-depart-case", "/api/triage/origin",
                     "/api/triage/duplicate", "/api/triage/undo-duplicate"}
# Taking a case out of the totals, or back in: only the head nurse, and with a PIN typed recently
SUPERVISOR_PATHS = {"/api/triage/duplicate", "/api/triage/undo-duplicate"}
HEAD_NURSE_ONLY = "เคสซ้ำตัดออกหรือเอากลับได้เฉพาะหัวหน้าเวร ให้หัวหน้าเวรล็อกอินก่อน"


def triage_tap(ws: str, uid: str, reader: str, page: dict | None) -> dict:
    res = triage_rpc("select app.triage_card_context(%s)", (uid,))
    res.update(tap_id=str(uuid.uuid4()), workstation_id=ws, reader=reader, state="TRIAGE_CARD")
    deliver(page, "triage_tap", res)
    return res


def cards_rpc(sql: str, params: tuple) -> dict:
    """Run a card-management RPC; database details go to the server log, not to the screen."""
    try:
        return db_rpc(sql, params, CARDS_ACTOR_ID)
    except (psycopg.errors.UndefinedFunction, psycopg.errors.UndefinedTable, psycopg.errors.UndefinedColumn):
        return {"ok": False, "outcome": "NOT_INSTALLED",
                "message": "ฐานข้อมูลยังไม่ได้ติดตั้งส่วนจัดการบัตร (รัน ./update.sh)"}
    except psycopg.Error as e:
        print(f"[cards] database error: {db_error_code(e)}", flush=True)
        return {"ok": False, "outcome": "ERROR", "message": db_error_text(e)}


def cards_tap(ws: str, uid: str, reader: str, page: dict | None, prefix: str = "N-") -> dict:
    res = cards_rpc("select app.card_lookup_uid(%s, %s)", (uid, prefix or "N-"))
    res.update(tap_id=str(uuid.uuid4()), workstation_id=ws, reader=reader, state="CARD_SCAN")
    deliver(page, "card_scan", res)
    return res


def card_level(raw) -> int | None:
    """ESI level printed on a coloured card; None = the card has no colour."""
    if raw is None or (type(raw) is int and 1 <= raw <= 5):
        return raw
    raise ValueError("card level must be 1-5")


def parse_triaged_at(raw):
    """Optional backfilled time; must carry a timezone so it is never guessed."""
    if not raw:
        return None
    value = datetime.fromisoformat(raw)
    if value.tzinfo is None:
        raise ValueError("triaged_at needs a timezone")
    return value


def demo_patients_present() -> bool:
    """True when the synthetic patients of demo mode are in this database. HiWin rows carry no names, so names identify them."""
    with db.connect(DATABASE_URL) as conn:
        return conn.execute("""select exists (select 1 from app.his_patient where (hn, last_name) in
                               (('000012345', 'หนึ่ง'), ('000054321', 'สองวิสิท'), ('000099999', 'สาม')))""").fetchone()[0]


def get_bridge_status(ws: str) -> dict:
    with bridge_lock:
        info = bridges.get(ws)
    if not info:
        return {"online": False, "reader": None, "last_seen_sec": None}
    age = round(time.time() - info["seen_at"], 1)
    return {
        "online": age < 35 and bool(info.get("reader")),
        "reader": info.get("reader"),
        "last_seen_sec": age,
    }


HTML = r"""<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ห้องบัตร (ผูกบัตร NFC) · NYFlow</title>
<style>
  :root { --bg:#f1f5f9; --card:#fff; --ink:#0f172a; --muted:#475569; --line:#cbd5e1; --pri:#0f172a; --blue:#1d4ed8; --ok:#15803d; --err:#b91c1c; }
  * { box-sizing:border-box; }
  body { font-family:system-ui,-apple-system,"Noto Sans Thai","Leelawadee UI",sans-serif; margin:0; background:var(--bg); color:var(--ink); font-size:15px; line-height:1.45; }
  button, input, a { font:inherit; }
  button { cursor:pointer; }
  :focus-visible { outline:3px solid var(--blue); outline-offset:2px; }

  header.top-header { background:#0f172a; color:#fff; padding:10px 16px; display:flex; flex-wrap:wrap; gap:8px 20px; align-items:center; }
  header.top-header nav { display:flex; background:rgba(255,255,255,.12); border-radius:9px; padding:3px; flex-wrap:wrap; }
  header.top-header nav a { color:#fff; text-decoration:none; padding:8px 14px; border-radius:7px; font-weight:600; }
  header.top-header nav a[aria-current] { background:#fff; color:#0f172a; }
  .top-right { margin-left:auto; display:flex; align-items:center; gap:10px; font-size:14px; flex-wrap:wrap; }
  .wrap { max-width:760px; margin:16px auto 32px; padding:0 16px; transition:max-width .15s ease; }

  /* โหมดแถบเล็ก (Compact HI7): ย่อเหลือแถบลอย 360px เมื่อผู้ใช้กดสลับเอง */
  body.compact { padding:8px; }
  body.compact header.top-header { display:none; }
  body.compact .wrap { max-width:360px; margin:0 auto; padding:0; }
  body.compact .drawer { display:none; margin-top:8px; }
  body.compact.expanded .drawer { display:block; }
  body:not(.compact) .bar { display:none; }
  body:not(.compact) .drawer { display:block; }

  .bar { background:#0f172a; color:#fff; border-radius:10px; padding:8px 10px; display:flex; align-items:center; justify-content:space-between; gap:6px; }
  .bar-left { display:flex; align-items:center; gap:7px; min-width:0; }
  .dot { width:11px; height:11px; border-radius:999px; background:#94a3b8; flex:0 0 auto; }
  .dot.ok { background:#22c55e; }
  .dot.err { background:#ef4444; }
  .bar-title { font-weight:700; font-size:13px; white-space:nowrap; }
  .bar-sub { font-size:11px; color:#cbd5e1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .bar-btns { display:flex; gap:4px; flex:0 0 auto; }
  .bar-btn { font-size:12px; font-weight:600; padding:5px 9px; border-radius:7px; border:1px solid rgba(255,255,255,.25); background:rgba(255,255,255,.12); color:#fff; cursor:pointer; }
  .bar-btn:hover { background:rgba(255,255,255,.22); }

  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .between { justify-content:space-between; }
  .badge { display:inline-block; padding:3px 9px; border-radius:999px; font-size:12px; font-weight:600; background:#e2e8f0; color:#334155; }
  .ok { background:#dcfce7; color:#166534; }
  .warn { background:#fef9c3; color:#854d0e; }
  .err { background:#fee2e2; color:#991b1b; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; margin-top:12px; }
  .card:first-child { margin-top:0; }
  input[type=text] { font-size:15px; padding:9px 11px; min-height:42px; border-radius:8px; border:1px solid #94a3b8; width:100%; background:#fff; }
  button.btn, .card button { font-size:14px; font-weight:600; padding:9px 14px; min-height:42px; border-radius:8px; border:1px solid var(--pri); cursor:pointer; background:var(--pri); color:#fff; }
  .card button.sec { background:#fff; color:var(--ink); border-color:#94a3b8; }
  .card button.sm { font-size:13px; padding:5px 10px; min-height:34px; }
  .visit { border:2px solid var(--line); padding:9px 11px; border-radius:8px; margin-top:6px; cursor:pointer; font-size:14px; background:#fff; }
  .visit.sel { border-color:var(--blue); background:#eff6ff; }
  .muted { font-size:13px; color:var(--muted); }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .ev { border-top:1px solid #e2e8f0; padding:6px 0; font-size:13px; }
  .audit-body { display:none; margin-top:8px; }
  body.show-audit .audit-body { display:block; }

  @media (max-width:800px) {
    header.top-header { padding:10px; } header.top-header nav { width:100%; } header.top-header nav a { flex:1; text-align:center; padding:8px 6px; font-size:14px; } .top-right { margin-left:0; }
  }
</style>
</head>
<body>
<header class="top-header">
  <nav aria-label="เลือกหน้าจอ">
    <a href="/" aria-current="page">ห้องบัตร</a>
    <a id="triageLink" href="/triage">คัดกรอง ER (ESI)</a>
    <a id="cardsLink" href="/cards">จัดการบัตร NFC</a>
    <a id="summaryLink" href="/er-summary">สรุปเวร ER</a>
  </nav>
  <span id="hiwin"></span>
  <div class="top-right">
    <span id="topDot" class="dot" title="สถานะ ACR122U"></span>
    <span><span id="topWs"></span> · <span id="topReader">กำลังตรวจเครื่องอ่าน</span></span>
    <button id="topDemoBtn" class="bar-btn" style="display:none" onclick="demoTap('07B84E77')">แตะจำลอง</button>
    <button class="bar-btn" onclick="toggleMode()">โหมดแถบเล็ก (HI7)</button>
  </div>
</header>

<div class="wrap">
  <!-- Slim idle bar: optional compact mode for sitting on HI7's top bar -->
  <div class="bar">
    <div class="bar-left">
      <span id="bridgeDot" class="dot" title="สถานะ ACR122U"></span>
      <div style="min-width:0">
        <div class="bar-title">NYFlow · <span id="wsName"></span> <span id="demoTag" class="badge warn" style="display:none;font-size:10px;padding:1px 5px">ทดสอบ</span></div>
        <div id="barSub" class="bar-sub">รอแตะบัตร NFC...</div>
      </div>
    </div>
    <div class="bar-btns">
      <button id="demoTapBtn" class="bar-btn" style="display:none" onclick="demoTap('07B84E77')" title="จำลองแตะบัตร 07B84E77">แตะจำลอง</button>
      <button id="expandBtn" class="bar-btn" onclick="toggleExpand()">ขยาย</button>
      <button id="modeBtn" class="bar-btn" onclick="toggleMode()">เต็มจอ</button>
    </div>
  </div>

  <!-- Active binding workspace -->
  <div class="drawer">
    <div id="tapOwnerWarn" class="card warn" role="alert" hidden style="font-weight:600">หน้าอื่นที่ใช้ชื่อจุดนี้กำลังรับบัตรอยู่ แตะบัตรแล้วจะไม่ขึ้นที่นี่ คลิกที่หน้านี้หนึ่งครั้งก่อนแตะบัตร</div>
    <div class="card">
      <div class="row between">
        <span id="state" class="badge">พร้อมใช้งาน · รอแตะบัตร NFC</span>
        <span id="sseBadge" class="badge">กำลังเชื่อมต่อ...</span>
      </div>
      <div id="enc" style="margin-top:8px;font-size:14px"></div>
      <div class="muted" style="margin-top:6px">เครื่องอ่าน: <b id="bridgeStatus">รอสัญญาณ...</b></div>
    </div>

    <div class="card">
      <label for="hn" style="font-size:14px"><b>สแกนบาร์โค้ด HN</b> <span class="muted">(รองรับแป้นไทยอัตโนมัติ)</span></label>
      <div class="row" style="margin-top:8px">
        <input id="hn" type="text" placeholder="สแกนหรือพิมพ์ HN แล้วกด Enter..." style="flex:1" onkeydown="if(event.key==='Enter')lookup()">
        <button onclick="lookup()">ค้นหา HN</button>
      </div>
      <div id="visits" style="margin-top:8px"></div>

      <div id="verifyBox" style="display:none;margin-top:12px;padding-top:10px;border-top:1px solid #e2e8f0">
        <label class="row" style="cursor:pointer;font-size:14px;font-weight:600">
          <input type="checkbox" id="chk" style="width:18px;height:18px">
          <span>ยืนยันตัวตนแล้ว ≥2 ตัวระบุ (ชื่อ-สกุล + วันเกิด/HN)</span>
        </label>
        <div class="row" style="margin-top:10px">
          <button id="btnBind" onclick="doBind(false)">ยืนยันผูกบัตร</button>
          <button class="sec sm" onclick="doBind(true)">บันทึก HN ไว้ก่อน (รอเปิด Visit)</button>
        </div>
      </div>
      <div id="result" style="margin-top:8px;font-size:14px;font-weight:600"></div>
    </div>

    <div class="card">
      <div class="row between">
        <b style="font-size:14px">ประวัติการทำรายการล่าสุด</b>
        <div class="row">
          <button class="sec sm" onclick="toggleAudit()">แสดง/ซ่อน</button>
          <button class="sec sm" onclick="loadEvents()">รีเฟรช</button>
        </div>
      </div>
      <div id="events" class="audit-body"></div>
    </div>
  </div>
</div>

<script src="/auth.js"></script>
<script src="/hiwin.js" data-src="/api/health" data-page="link"></script>
<script src="/presence.js"></script>
<script>
const params = new URLSearchParams(location.search);
const WS = params.get('ws') || 'WS-REG-01';
document.getElementById('wsName').textContent = WS;
document.getElementById('topWs').textContent = WS;
document.getElementById('triageLink').href = '/triage?ws=' + encodeURIComponent(WS);
document.getElementById('cardsLink').href = '/cards?ws=' + encodeURIComponent(WS);
document.getElementById('summaryLink').href = '/er-summary?ws=' + encodeURIComponent(WS);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
if (params.get('mode') === 'compact') document.body.classList.add('compact');

let sess = null, selectedVn = null, currentHn = null, collapseTimer = null, lookupNo = 0;

// ล้างผลค้นเดิม: ผลของ HN หนึ่งต้องไม่ค้างไปใช้กับอีก HN หรืออีกบัตร
function clearLookup() {
  lookupNo++;
  selectedVn = null; currentHn = null;
  document.getElementById('visits').innerHTML = '';
  document.getElementById('verifyBox').style.display = 'none';
  document.getElementById('chk').checked = false;
}
document.getElementById('hn').addEventListener('input', () => { if (currentHn || lookupNo) clearLookup(); });

function setExpanded(on) {
  if (collapseTimer) { clearTimeout(collapseTimer); collapseTimer = null; }
  document.body.classList.toggle('expanded', !!on);
  document.getElementById('expandBtn').textContent = document.body.classList.contains('expanded') ? 'ยุบ' : 'ขยาย';
}
function toggleExpand() { setExpanded(!document.body.classList.contains('expanded')); }
function toggleMode() {
  document.body.classList.toggle('compact');
}
function toggleAudit() {
  document.body.classList.toggle('show-audit');
  loadEvents();
}

function updateBridge(b) {
  const el = document.getElementById('bridgeStatus');
  const dot = document.getElementById('bridgeDot');
  const topDot = document.getElementById('topDot');
  const topReader = document.getElementById('topReader');
  if (b && b.online) {
    const hw = b.reader || 'ACR122U';
    el.textContent = hw + ' พร้อมใช้งาน';
    el.style.color = '#166534';
    dot.className = 'dot ok';
    dot.title = hw;
    topDot.className = 'dot ok';
    topDot.title = hw;
    topReader.textContent = 'เครื่องอ่านพร้อม';
    topReader.title = hw;
  } else {
    el.textContent = 'ยังไม่เชื่อมต่อ (ตรวจ USB และโปรแกรมเชื่อมบัตร)';
    el.style.color = '#991b1b';
    dot.className = 'dot err';
    topDot.className = 'dot err';
    topReader.textContent = 'เครื่องอ่านยังไม่เชื่อมต่อ';
    topReader.title = '';
  }
}

async function init() {
  try {
    const h = await fetch('/api/health?ws=' + encodeURIComponent(WS)).then(r => r.json());
    if (h.demo_mode) {
      document.getElementById('demoTag').style.display = 'inline-block';
      document.getElementById('demoTapBtn').style.display = 'inline-block';
      document.getElementById('topDemoBtn').style.display = 'inline-block';
    }
    updateBridge(h.bridge);
  } catch { updateBridge(null); }
  loadEvents();
}

const NY = nyPresence('registration', WS, r => { document.getElementById('tapOwnerWarn').hidden = !r.owner || r.mine; });
const es = NY.attach(new EventSource(NY.url));
es.onopen = () => {
  const b = document.getElementById('sseBadge');
  b.textContent = 'เชื่อมต่อสด';
  b.className = 'badge ok';
};
es.onerror = () => {
  const b = document.getElementById('sseBadge');
  b.textContent = 'หลุดการเชื่อมต่อ';
  b.className = 'badge err';
};
es.addEventListener('bridge_status', e => updateBridge(JSON.parse(e.data)));
es.addEventListener('card_tap', e => {
  const data = JSON.parse(e.data);
  setExpanded(true);
  sess = null; clearLookup();
  document.getElementById('hn').value = '';
  document.getElementById('result').textContent = '';
  if (!data.ok) {
    document.getElementById('state').textContent = 'อ่านบัตรไม่สำเร็จ';
    document.getElementById('state').className = 'badge err';
    document.getElementById('enc').textContent = data.error || 'ไม่สามารถเปิดรายการบัตรได้';
    document.getElementById('barSub').textContent = 'บัตรผิดพลาด: ' + (data.card_uid || '');
    return;
  }
  sess = data;
  const en = sess.encounter;
  const arr = new Date(en.arrived_at).toLocaleTimeString('th-TH', {hour:'2-digit', minute:'2-digit'});
  const stLabel = {temporary:'รอผูก Visit', pending_vn:'รอเปิด Visit', bound:'ผูก Visit แล้ว'}[en.registration_status] || en.registration_status;
  document.getElementById('barSub').textContent = `${sess.card_label} · มาถึง ${arr} · ${stLabel}`;
  document.getElementById('state').textContent = (sess.state === 'ALREADY_BOUND' ? 'ผูกบัตรแล้ว' : 'รอผูกบัตร') + ' · ' + sess.card_label;
  document.getElementById('state').className = 'badge ' + (sess.state === 'ALREADY_BOUND' ? 'ok' : 'warn');
  document.getElementById('enc').innerHTML =
    `มาถึง <b>${arr} น.</b> · จุด <b>${esc(en.current_location)}</b> · คัดกรอง <b>${esc(en.current_acuity || '-')}</b> · สถานะ <b>${esc(stLabel)}</b>` +
    (en.his_visit_number ? ` · VN <b>${esc(en.his_visit_number)}</b>` : '');
  document.getElementById('hn').focus();
});

async function demoTap(uid) {
  await fetch('/api/demo/tap', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({workstation_id: WS, card_uid: uid, view: 'registration'})
  });
}

async function lookup() {
  clearLookup();
  const raw = document.getElementById('hn').value, no = lookupNo;
  let r;
  try {
    r = await fetch('/api/lookup', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({hn: raw})
    }).then(x => x.json());
  } catch {
    if (no === lookupNo) document.getElementById('visits').innerHTML = '<span class="badge err">ติดต่อระบบไม่ได้ กรุณาลองใหม่</span>';
    return;
  }
  if (no !== lookupNo) return; // แตะบัตรใหม่หรือแก้ HN ไปแล้ว

  if (!r.ok) {
    document.getElementById('visits').innerHTML = `<span class="badge err">${esc(r.error || 'รูปแบบ HN ไม่ถูกต้อง')}</span>`;
    return;
  }
  currentHn = r.hn; selectedVn = null;
  let html = r.was_thai_converted ? `<div class="badge warn">แปลงแป้นไทย → HN ${esc(r.hn)}</div>` : '';
  if (r.zero_pii) {
    html += `<div class="badge ok" style="margin-top:4px">ฐานสำรอง HiWin (Zero-PII) · ยืนยันชื่อ-สกุลบน HI7</div>`;
  }
  if (!r.visits.length) {
    html += `<div class="muted" style="margin-top:4px">ไม่พบ Visit วันนี้สำหรับ HN <b>${esc(r.hn)}</b> (กด «บันทึก HN ไว้ก่อน» ได้)</div>`;
  } else {
    if (r.multiple) html += `<div class="badge warn" style="margin-top:4px">พบ ${r.count} Visits · กรุณาเลือกเอง</div>`;
    r.visits.forEach(v => {
      const boundTag = v.already_bound ? ' <span class="badge ok">ผูกแล้ว</span>' : '';
      const regTime = v.registered_at ? new Date(v.registered_at).toLocaleTimeString('th-TH', {hour:'2-digit', minute:'2-digit'}) : '-';
      const sub = r.zero_pii
        ? `เปิด Visit ${esc(regTime)} น. · ยืนยันชื่อบน HI7`
        : `${esc(v.display_name)} · เกิด ${esc(v.birthdate || '-')}`;
      html += `<div class="visit" onclick="pick('${esc(v.vn)}', this)">` +
        `<b>VN ${esc(v.vn)}</b> (${esc(v.service_point)})${boundTag}<br>` +
        `<span class="muted">${sub}</span></div>`;
    });
    if (r.visits.length === 1) {
      selectedVn = r.visits[0].vn;
      setTimeout(() => {
        const first = document.querySelector('.visit');
        if (first) first.classList.add('sel');
      }, 0);
    }
  }
  document.getElementById('visits').innerHTML = html;
  document.getElementById('verifyBox').style.display = 'block';
}

function pick(vn, el) {
  selectedVn = vn;
  document.querySelectorAll('.visit').forEach(x => x.classList.remove('sel'));
  el.classList.add('sel');
}

async function doBind(pending) {
  const el = document.getElementById('result');
  if (!sess) { el.innerHTML = '<span class="badge err">กรุณาแตะบัตร NFC ก่อนผูก Visit</span>'; return; }
  if (!currentHn) { el.innerHTML = '<span class="badge err">กรุณาค้นหา HN ก่อน</span>'; return; }
  if (!pending && !selectedVn) { el.innerHTML = '<span class="badge err">กรุณาเลือก Visit ก่อน</span>'; return; }
  if (!document.getElementById('chk').checked) { el.innerHTML = '<span class="badge err">กรุณาติ๊กยืนยันตัวตนก่อน</span> ยังไม่ได้บันทึก'; return; }
  const at = sess, vn = pending ? null : selectedVn, hn = currentHn;
  const who = () => sess === at ? '' : `บัตรก่อนหน้า ${esc(at.card_label)}: `;
  let res;
  try {
    res = await fetch('/api/bind', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        session_id: at.session_id,
        workstation_id: WS,
        hn, vn,
        identity_verified: true,
        allow_pending_vn: pending,
        idempotency_key: [at.session_id, hn, vn || 'pending'].join('-')
      })
    }).then(x => x.json());
    if (res.unconfirmed) throw res;  // การเชื่อมต่อฐานข้อมูลขาดกลางทาง อาจผูกไปแล้ว กดซ้ำได้ไม่ผูกซ้อน
  } catch {
    el.innerHTML = who() + (sess === at ? '<span class="badge err">ติดต่อระบบไม่ได้</span> กรุณากดยืนยันผูกบัตรอีกครั้ง'
      : '<span class="badge err">ยังไม่ทราบว่าบันทึกหรือไม่</span> แตะบัตรใบนั้นเพื่อตรวจอีกครั้ง');
    return;
  }

  if (res.ok) {
    el.innerHTML = who() + `<span class="badge ok">ผูกบัตรสำเร็จ</span> ${esc(res.his_vn ? 'VN ' + res.his_vn : 'HN ' + res.his_hn + ' (รอเปิด Visit)')}`;
    loadEvents();
    if (sess !== at) return;
    document.getElementById('barSub').textContent = `ผูกสำเร็จ ${res.his_vn || res.his_hn} · รอแตะบัตรถัดไป`;
    if (document.body.classList.contains('compact')) {
      collapseTimer = setTimeout(() => setExpanded(false), 3000);
    }
  } else {
    el.innerHTML = who() + `<span class="badge err">ผูกบัตรไม่สำเร็จ</span> ${esc(res.message || res.error || '')}`;
  }
}

async function loadEvents() {
  const rows = await fetch('/api/recent-events').then(r => r.json());
  document.getElementById('events').innerHTML = rows.map(r =>
    `<div class="ev"><b>${r.event_type}</b> · ${new Date(r.created_at).toLocaleTimeString('th-TH')} · ` +
    `${esc(r.old_value || '-')} → <b>${esc(r.new_value || '-')}</b> <span class="muted">(${esc(r.note)})</span></div>`
  ).join('') || '<div class="muted">ยังไม่มีเหตุการณ์</div>';
}

init();
</script>
</body>
</html>
"""


TRIAGE_HTML = (Path(__file__).parent / "triage.html").read_bytes()
PRESENCE_JS = (Path(__file__).parent / "presence.js").read_bytes()
CARDS_HTML = (Path(__file__).parent / "cards.html").read_bytes()
SUMMARY_HTML = (Path(__file__).parent / "summary.html").read_bytes()
STAFF_HTML = (Path(__file__).parent / "staff.html").read_bytes()
HIWIN_JS = (Path(__file__).parent / "hiwin.js").read_bytes()
STAFF_JS = (Path(__file__).parent / "staff.js").read_bytes()

BANGKOK = timezone(timedelta(hours=7))
ORIGIN_LABELS = {"walk_in": "มาเอง", "opd": "OPD", "other_unit": "หน่วยอื่น", "other_hospital": "รพ.อื่น", "unspecified": "ไม่ได้ระบุ"}
DELAY_LABELS = {
    "wait_doctor": "รอแพทย์ตรวจ",
    "wait_lab_xray": "รอผล Lab / X-ray / CT",
    "wait_observe": "สังเกตอาการ / ให้ยา-สารน้ำ",
    "wait_bed": "รอเตียง Admit",
    "wait_refer_accept": "รอปรึกษาแพทย์รับ Refer",
    "wait_refer": "รอประสานงาน / รถ Refer",
    "wait_pharmacy": "รอรับยา / การเงิน",
    "wait_relative": "รอญาติ / รับกลับ",
    "forgot_depart": "ลืมกดจำหน่าย",
    "other": "อื่นๆ",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[http] {self.address_string()} - {fmt % args}", flush=True)

    def _json(self, code: int, obj) -> None:
        body = json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        n = int(self.headers.get("Content-Length", "0"))
        if n <= 0:
            return {}
        return json.loads(self.rfile.read(n).decode("utf-8"))

    def _check_bridge_token(self) -> bool:
        return linkauth.bridge_token_ok(BRIDGE_TOKEN, self.headers.get("X-Bridge-Token", ""))

    def _send(self, code: int, ctype: str, body: bytes, headers: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _er_period(self, qs: dict, as_csv: bool) -> None:
        def arg(name, default=""):
            return (qs.get(name) or [default])[0].strip() or default
        try:
            today = datetime.now(BANGKOK).date()
            period = er_period.resolve(arg("kind"), arg("date", today.isoformat()), today)
            res = triage_rpc("select app.er_period_days(%s::date, %s::date)", (period["from"], period["until"]))
            if res.get("ok"):
                res = er_period.report(period, res["days"], arg("shift", "all"))
        except er_period.PeriodError as e:
            self._json(400, {"ok": False, "message": str(e)})
            return
        if not res.get("ok"):
            self._json(503, res)
        elif not as_csv:
            self._json(200, res)
        else:
            name = f"er-report-{period['kind']}-{period['from']}-{res['shift']}.csv"
            self._send(200, "text/csv; charset=utf-8", er_period.csv_text(res, ORIGIN_LABELS, DELAY_LABELS).encode("utf-8"),
                       {"Content-Disposition": f'attachment; filename="{name}"'})

    def _gate(self, path: str, query: str) -> bool:
        """Allowlist + point login. Returns False after it has already answered."""
        request_staff_id.set(None)
        self.point = None
        self.client_ip, self.secure = ip, secure = AUTH.client(self.client_address[0], self.headers)
        if path != "/api/health" and AUTH.require_https and not secure:
            self._json(403, {"ok": False, "error": "https_required", "message": "เปิด NYFlow Link ด้วยที่อยู่ https:// เท่านั้น"})
            return False
        if path != "/api/health" and not AUTH.ip_allowed(ip):
            self._json(403, {"ok": False, "error": "workstation_not_allowed", "message": "เครื่องนี้ไม่ได้รับอนุญาตให้ใช้ NYFlow Link"})
            return False
        need = linkauth.required_point(path)
        if need is None or not AUTH.enabled:
            return True
        point = AUTH.point_from_cookie(self.headers.get("Cookie"))
        self.point = point
        if point and need in ("any", point):
            return True
        if self.command == "GET" and not path.startswith("/api/"):
            target = path + ("?" + query if query else "")
            self._send(303, "text/plain; charset=utf-8", b"", {"Location": "/login?next=" + quote(target, safe="")})
            return False
        body = json.dumps({"ok": False, "error": "login_required" if not point else "wrong_point",
                           "message": "กรุณาใส่รหัสประจำจุดใหม่" if not point else "รหัสนี้ใช้กับหน้านี้ไม่ได้"},
                          ensure_ascii=False).encode("utf-8")
        self._send(401 if not point else 403, "application/json; charset=utf-8", body,
                   {"X-Login-Required": "1"} if not point else None)
        return False

    def _login_routes(self, parsed) -> bool:
        """Handles /login, /logout and /auth.js. Returns True when it answered."""
        path = parsed.path
        if path == "/auth.js" and self.command == "GET":
            self._send(200, "application/javascript; charset=utf-8", linkauth.AUTH_JS)
            return True
        if path == "/logout":
            if STAFF.enabled:
                try:
                    STAFF.logout(self._staff_token(), ip=self.client_ip)
                except psycopg.Error as e:
                    print(f"[staff] database error: {db_error_code(e)}", flush=True)
            self._send(303, "text/plain; charset=utf-8", b"", {"Location": "/login", "Set-Cookie": AUTH.clear_cookie_header()})
            return True
        if path != "/login":
            return False
        if not AUTH.enabled:
            self._send(303, "text/plain; charset=utf-8", b"", {"Location": "/"})
            return True
        if self.command == "GET":
            nxt = linkauth.safe_next((parse_qs(parsed.query).get("next") or [""])[0])
            self._send(200, "text/html; charset=utf-8", linkauth.login_page(nxt))
            return True
        n = min(int(self.headers.get("Content-Length", "0") or 0), 4096)
        code, nxt = linkauth.parse_login_form(self.rfile.read(n))
        result = AUTH.try_login(self.client_ip, code)
        if result == "locked":
            self._send(429, "text/html; charset=utf-8", linkauth.login_page(nxt, "ใส่รหัสผิดหลายครั้ง กรุณารอ 5 นาที"))
        elif result == "bad":
            self._send(401, "text/html; charset=utf-8", linkauth.login_page(nxt, "รหัสไม่ถูกต้อง"))
        else:
            need = linkauth.required_point(urlparse(nxt).path) if nxt else None
            dest = nxt if need in ("any", result) else linkauth.HOME[result]
            self._send(303, "text/plain; charset=utf-8", b"", {"Location": dest, "Set-Cookie": AUTH.cookie_header(result, self.secure)})
        return True

    def _staff_token(self) -> str:
        return staff.token_from_cookie(self.headers.get("Cookie"))

    def _staff_gate(self, path: str, body: dict) -> bool:
        """Who is saving. Returns False after it has already answered. The body can only disagree, never choose."""
        ws, ip = str(body.get("workstation_id") or "")[:60] or None, self.client_ip
        head_nurse = path in SUPERVISOR_PATHS
        admin = path.startswith("/api/staff/admin/") or head_nurse
        who = STAFF.current(self._staff_token(), touch=True, fresh=admin)
        if not who:
            again = admin and STAFF.current(self._staff_token(), touch=False)  # logged in, but the PIN was typed too long ago
            if not again:
                STAFF.denied("write_denied", None, ws, ip, path)
            if again and head_nurse and not again["supervisor"]:   # a PIN would not help this person
                STAFF.denied("admin_denied", again, ws, ip, path)
                self._json(403, staff.fail("NOT_SUPERVISOR", HEAD_NURSE_ONLY))
                return False
            why = ("ใส่ PIN อีกครั้งก่อนตัดหรือเอาเคสซ้ำกลับ" if head_nurse else "ใส่ PIN อีกครั้งก่อนจัดการบัญชีเจ้าหน้าที่") if again else "ล็อกอินด้วยบัญชีของตัวเองก่อนบันทึก"
            self._send(401, "application/json; charset=utf-8",
                       json.dumps(staff.fail("STAFF_LOGIN_REQUIRED", why), ensure_ascii=False).encode("utf-8"),
                       {"X-Staff-Required": "1"})
            return False
        if body.get("staff_id") != who["id"]:
            STAFF.denied("write_other_person", who, ws, ip, path)
            self._json(409, staff.fail("STAFF_CHANGED", f"รายการนี้กดไว้ก่อน {who['name']} ล็อกอิน จึงไม่บันทึกในชื่อนี้ ให้ผู้ที่กดล็อกอินแล้วลองอีกครั้ง หรือกดเริ่มใหม่"))
            return False
        if admin and not who["supervisor"]:
            STAFF.denied("admin_denied", who, ws, ip, path)
            self._json(403, staff.fail("NOT_SUPERVISOR", HEAD_NURSE_ONLY if head_nurse else "หน้านี้ใช้ได้เฉพาะหัวหน้าเวร"))
            return False
        request_staff_id.set(who["id"])
        return True

    def _staff_routes(self, path: str, body: dict) -> None:
        ws, ip = str(body.get("workstation_id") or "")[:60] or None, self.client_ip
        if not STAFF.enabled:
            self._json(404, staff.fail("STAFF_LOGIN_OFF", "ยังไม่ได้เปิดล็อกอินรายคน"))
        elif path == "/api/staff/login":
            res, token = STAFF.login(body.get("code"), body.get("pin"), body.get("new_pin"), ws, ip, self._staff_token())
            raw = json.dumps(res, ensure_ascii=False).encode("utf-8")
            self._send(200, "application/json; charset=utf-8", raw, {"Set-Cookie": staff.cookie_header(token, self.secure)} if token else None)
        elif path == "/api/staff/logout":
            STAFF.logout(self._staff_token(), ws, ip)
            self._send(200, "application/json; charset=utf-8", b'{"ok": true}', {"Set-Cookie": staff.cookie_header("")})
        elif path == "/api/staff/touch":
            self._json(200, {"ok": STAFF.current(self._staff_token(), touch=True) is not None})
        elif path == "/api/staff/admin/list":
            self._json(200, STAFF.listing())
        else:
            by = request_staff_id.get()
            if path == "/api/staff/admin/add":
                self._json(200, STAFF.add(body.get("code"), body.get("name"), body.get("supervisor") is True, by, ws, ip))
            elif path == "/api/staff/admin/reset":
                self._json(200, STAFF.reset(body.get("code"), by, ws, ip))
            elif path == "/api/staff/admin/active" and type(body.get("active")) is bool:
                self._json(200, STAFF.set_active(body.get("code"), body["active"], by, ws, ip))
            else:
                self._json(404, {"ok": False, "error": "not_found"})

    def _triage_post(self, path: str, body: dict) -> None:
        ws = (body.get("workstation_id") or "").strip()
        key = (body.get("idempotency_key") or "").strip()
        try:
            if not ws or not key:
                raise ValueError("workstation_id and idempotency_key are required")
            esi = body.get("esi")
            if path in TRIAGE_ESI_PATHS and (type(esi) is not int or not 1 <= esi <= 5):
                raise ValueError("esi must be 1-5")
            if any(len(body.get(k) or "") > n for k, n in (("reason", 200), ("note", 200))):
                raise ValueError("text too long")
            triaged_at = parse_triaged_at(body.get("triaged_at"))
            expected = body.get("expected_encounter_id")
            expected = str(uuid.UUID(expected)) if expected else None
            card_id = body.get("expected_card_id")
            card_id = str(uuid.UUID(card_id)) if card_id else None
            # The card colour the nurse was warned about and confirmed; the database compares it with the real card
            colour_ack = card_level(body.get("card_level_ack"))
            # Number of the last assessment the nurse saw. Screens loaded before this field existed do not send it.
            revision = body.get("expected_revision")
            if revision is not None and type(revision) is not int:
                raise ValueError("expected_revision must be a number")
            # Where the patient came from: optional everywhere, never blocks saving an ESI
            origin = body.get("origin")
            if origin is not None and origin not in origin_api.ORIGINS:
                raise ValueError("origin is not in the list")
            if path in TRIAGE_CASE_PATHS:
                encounter_id = str(uuid.UUID(body.get("encounter_id") or ""))
            if path == "/api/triage/duplicate":
                duplicate_of = str(uuid.UUID(body.get("duplicate_of") or ""))
        except (ValueError, TypeError, AttributeError) as e:
            self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลที่ส่งไม่ถูกต้อง", "error": str(e)})
            return

        if path in SUPERVISOR_PATHS and not STAFF.required(self.command, path, self.point):
            # Without a login per person nobody can tell who the head nurse is, so nobody may
            self._json(403, staff.fail("STAFF_LOGIN_OFF", "ต้องเปิดล็อกอินรายคนก่อน จึงจะตัดเคสซ้ำได้"))
            return

        colour = ("select app.er_colour_guard(%s::jsonb, %s::int, %s)", (colour_ack, ws))
        save = ("select app.er_origin_guard(app.er_save_guard(%s::jsonb, %s::int, %s, %s::bigint, %s), %s, %s)",
                (colour_ack, ws, revision, "expected_revision" in body, origin, ws))
        if path == "/api/triage/record":
            res = triage_rpc(
                "select app.triage_record_by_card(%s, %s, %s, %s::uuid, %s, %s, %s, %s::timestamptz, %s)",
                (ws, body.get("card_uid") or "", esi, expected, body.get("expected_acuity"),
                 body.get("confirmed") is True, body.get("reason"), triaged_at, key),
                save,
            )
        elif path == "/api/triage/record-no-card":
            bed = er_beds.pick(ER_BEDS, body.get("bed_label"))
            res = triage_rpc(
                "select app.triage_record_without_card(%s, %s, %s, %s::timestamptz, %s)",
                (ws, esi, bed, triaged_at, key),
                ("select app.er_origin_guard(%s::jsonb, %s, %s)", (origin, ws)),
            )
            if res["ok"] and body.get("bed_label") and not bed:
                res["bed_ignored"] = True  # the screen tells the nurse; the text itself is not kept anywhere
        elif path == "/api/triage/origin":
            res = triage_rpc("select app.er_set_origin(%s, %s::uuid, %s)", (ws, encounter_id, origin))
        elif path == "/api/triage/link-card":
            res = triage_rpc(
                "select app.triage_link_card(%s, %s::uuid, %s, %s::uuid, %s, %s)",
                (ws, encounter_id, body.get("card_uid") or "", expected, body.get("confirmed") is True, key),
                colour,
            )
        elif path == "/api/triage/record-case":
            res = triage_rpc(
                "select app.triage_record_by_case(%s, %s::uuid, %s, %s, %s, %s, %s::timestamptz, %s)",
                (ws, encounter_id, esi, body.get("expected_acuity"), body.get("confirmed") is True,
                 body.get("reason"), triaged_at, key),
                save,
            )
        elif path == "/api/triage/switch-card":
            res = triage_rpc(
                "select app.er_switch_card(%s, %s::uuid, %s, %s::uuid, %s, %s, %s)",
                (ws, encounter_id, body.get("card_uid") or "", card_id, body.get("reason"),
                 body.get("confirmed") is True, key),
                colour,
            )
        elif path == "/api/triage/depart-case":
            res = triage_rpc(
                "select app.er_depart_by_case(%s, %s::uuid, %s, %s::uuid, %s, %s, %s, %s)",
                (ws, encounter_id, body.get("disposition"), card_id, body.get("card_result"),
                 body.get("note"), key, body.get("delay_reason")),
            )
        elif path == "/api/triage/undo-depart-case":
            res = triage_rpc("select app.er_undo_depart_case(%s, %s::uuid, %s)", (ws, encounter_id, key))
        elif path == "/api/triage/duplicate":
            res = triage_rpc("select app.er_mark_duplicate(%s, %s::uuid, %s::uuid, %s::bigint, %s, %s)",
                             (ws, encounter_id, duplicate_of, revision, body.get("confirmed") is True, key))
        elif path == "/api/triage/undo-duplicate":
            res = triage_rpc("select app.er_undo_duplicate(%s, %s::uuid, %s)", (ws, encounter_id, key))
        else:
            self._json(404, {"ok": False, "error": "not_found"})
            return
        if res["ok"]:
            broadcast_triage_update()
            if path not in TRIAGE_ESI_PATHS and path != "/api/triage/origin":
                broadcast_cards_update()
        elif res.get("outcome") == "STALE" and "card" not in res and path in ("/api/triage/record", "/api/triage/record-case"):
            # The screen needs the newest values to show what changed
            now = (triage_rpc("select app.triage_card_context(%s)", (body.get("card_uid") or "",))
                   if path == "/api/triage/record" else
                   triage_rpc("select app.er_case_context(%s::uuid)", (encounter_id,)))
            if now.get("ok"):
                res["card"] = now
        self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

    def do_GET(self):
        parsed = urlparse(self.path)
        if not self._gate(parsed.path, parsed.query) or self._login_routes(parsed):
            return
        qs = parse_qs(parsed.query)
        ws = (qs.get("ws") or ["WS-REG-01"])[0]

        if parsed.path == "/":
            body = HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif parsed.path == "/triage":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(TRIAGE_HTML)))
            self.end_headers()
            self.wfile.write(TRIAGE_HTML)
        elif parsed.path == "/cards":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(CARDS_HTML)))
            self.end_headers()
            self.wfile.write(CARDS_HTML)
        elif parsed.path == "/presence.js":
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(PRESENCE_JS)))
            self.end_headers()
            self.wfile.write(PRESENCE_JS)
        elif parsed.path == "/staff.js":
            self._send(200, "application/javascript; charset=utf-8", STAFF_JS)
        elif parsed.path == "/hiwin.js":
            self._send(200, "application/javascript; charset=utf-8", HIWIN_JS)
        elif parsed.path == "/staff":
            self._send(200, "text/html; charset=utf-8", STAFF_HTML)
        elif parsed.path == "/api/staff/me":
            required = STAFF.enabled and self.point != "reg"
            try:
                who = STAFF.current(self._staff_token(), touch=False) if required else None
            except psycopg.Error as e:
                print(f"[staff] database error: {db_error_code(e)}", flush=True)
                self._json(503, staff.fail("ERROR", "ตรวจผู้ใช้งานไม่ได้"))
                return
            self._json(200, {"ok": True, "required": required, "staff": who})
        elif parsed.path == "/er-summary":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(SUMMARY_HTML)))
            self.end_headers()
            self.wfile.write(SUMMARY_HTML)
        elif parsed.path in ("/api/er/period", "/api/er/period.csv"):
            self._er_period(qs, parsed.path.endswith(".csv"))
        elif parsed.path in ("/api/er/summary", "/api/er/summary.csv"):
            raw_date = (qs.get("date") or [""])[0].strip() or None
            shift = (qs.get("shift") or ["all"])[0].strip() or "all"
            if raw_date:
                try:
                    datetime.strptime(raw_date, "%Y-%m-%d")
                except ValueError:
                    self._json(400, {"ok": False, "message": "รูปแบบวันที่ไม่ถูกต้อง (YYYY-MM-DD)"})
                    return
            res = triage_rpc("select app.er_summary(%s::date, %s)", (raw_date, shift))
            if not res.get("ok"):
                self._json(503, res)
                return
            los = triage_rpc("select app.er_los_minutes(%s::date)", (res["date"],))
            res["esi_los"] = er_period.day_esi_los(res, los.get("minutes"))
            if parsed.path == "/api/er/summary":
                self._json(200, res)
                return
            c, e, dp, l = res["counts"], res["by_esi"], res["by_disposition"], res["los"]
            rows = [
                ("หัวข้อ", "ค่า"),
                ("วันที่", res["date"]),
                ("เวร", res["shift"]),
                ("ผู้รับบริการ ER ทั้งหมด", c["total"]),
                ("จำหน่ายแล้ว", c["closed"]),
                ("ค้างใน ER", c["open"]),
                ("ผูก VN แล้ว", c["bound"]),
                ("รอผูก VN", c["pending_bind"]),
                ("ESI-1", e["ESI-1"]),
                ("ESI-2", e["ESI-2"]),
                ("ESI-3", e["ESI-3"]),
                ("ESI-4", e["ESI-4"]),
                ("ESI-5", e["ESI-5"]),
                ("กลับบ้าน (D/C)", dp["discharge"]),
                ("Admit", dp["admit"]),
                ("Refer", dp["refer"]),
                ("OPD / คลินิกอื่น", dp["opd"]),
                ("กลับก่อนตรวจ", dp["lwbs"]),
                ("เสียชีวิต", dp["dead"]),
                ("จำหน่ายแบบอื่นๆ", dp["other"]),
                # A day that was purged before this field existed has no by_origin
                *((f"ส่งมาจาก: {label}", res["by_origin"][k]) for k, label in ORIGIN_LABELS.items() if "by_origin" in res),
                ("LOS มัธยฐาน (นาที)", l["median_min"] if l["median_min"] is not None else ""),
                ("LOS เฉลี่ย (นาที)", l["avg_min"] if l["avg_min"] is not None else ""),
                ("LOS สูงสุด (นาที)", l["max_min"] if l["max_min"] is not None else ""),
                ("จำหน่ายออกเกิน 2 ชม. (ราย)", l["over_2h_count"]),
                ("ค้างใน ER เกิน 2 ชม. (ราย)", l["open_over_2h_count"]),
            ]
            for dr in res.get("delay_reasons") or []:
                rows.append((f"สาเหตุเกิน 2 ชม.: {DELAY_LABELS.get(dr['code'], dr['code'])}", dr["count"]))
            rows += [(), *er_period.esi_rows(res["esi_los"])]
            csv_lines = [",".join('"' + str(v).replace('"', '""') + '"' for v in r) for r in rows]
            body = ("\ufeff" + "\r\n".join(csv_lines) + "\r\n").encode("utf-8")
            fname = f"er-summary-{res['date']}-{res['shift']}.csv"
            self.send_response(200)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif parsed.path == "/api/cards":
            flt = (qs.get("filter") or ["all"])[0]
            search = (qs.get("search") or [""])[0]
            prefix = (qs.get("prefix") or ["N-"])[0]
            res = cards_rpc("select app.card_list(%s, %s, %s)", (flt, search, prefix))
            self._json(200 if res["ok"] else 503, res)
        elif parsed.path == "/api/triage/recent":
            res = triage_rpc("select app.triage_recent(%s)", (15,))
            self._json(200 if res["ok"] else 503, res)
        elif parsed.path == "/api/triage/open-cases":
            res = triage_rpc("select app.er_open_cases() || app.er_recent_duplicates()", ())
            self._json(200 if res["ok"] else 503, res)
        elif parsed.path in ("/api/triage/case", "/api/triage/duplicate-candidates"):
            try:
                encounter_id = str(uuid.UUID((qs.get("id") or [""])[0]))
            except ValueError:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลที่ส่งไม่ถูกต้อง"})
                return
            res = triage_rpc("select app.er_case_context(%s::uuid)" if parsed.path == "/api/triage/case" else
                             "select app.er_duplicate_candidates(%s::uuid)", (encounter_id,))
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)
        elif parsed.path == "/api/triage/recent-visits":
            try:
                self._json(200, er_recent_visits())
            except Exception as e:
                print(f"[triage/recent-visits] error: {e}", flush=True)
                self._json(503, {"ok": False, "message": "โหลดรายการ Visit ER ไม่ได้"})
        elif parsed.path == "/api/health":
            try:
                db_ok = db_rpc("select 1", ()) == 1
                staff_ready = STAFF.enabled and STAFF.supervisors() > 0
            except Exception as e:
                self._json(503, {"ok": False, "db": False, "error": str(e)})
                return
            self._json(200, {
                "ok": True,
                "db": db_ok,
                "demo_mode": DEMO_MODE,
                "hiwin_mode": "ovst_readonly" if hiwin.is_enabled() else "local_demo",
                "hiwin": hiwin.WATCH.view(),
                "workstation_id": ws,
                "bridge": get_bridge_status(ws),
                "https_required": AUTH.require_https,
                "staff_login": STAFF.enabled,
                "staff_ready": staff_ready,
                "er_beds": ER_BEDS,
            })
        elif parsed.path == "/api/recent-events":
            try:
                self._json(200, db_recent_events(10))
            except Exception as e:
                self._json(500, {"ok": False, "error": str(e)})
        elif parsed.path == "/api/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            q: queue.Queue = queue.Queue()
            view = (qs.get("view") or [""])[0]
            if view == "triage":
                channel = triage_subscribers
            elif view == "cards":
                channel = cards_subscribers
            else:
                channel, view = subscribers, "registration"
            cid = (qs.get("cid") or [""])[0][:64] or str(uuid.uuid4())
            with sub_lock:
                channel.setdefault(ws, []).append(q)
                # Unknown visibility until the page's first heartbeat: never counted as "in front" before that.
                presence.setdefault(ws, {})[cid] = {"view": view, "visible": False, "seen": 0.0, "activated": 0.0,
                                                      "connected": time.time(), "q": q}
            try:
                while True:
                    try:
                        msg = q.get(timeout=SSE_PING_S)
                        self.wfile.write(msg.encode("utf-8"))
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except Exception:
                pass
            finally:
                with sub_lock:
                    lst = channel.get(ws, [])
                    if q in lst:
                        lst.remove(q)
                    entry = presence.get(ws, {}).get(cid)
                    if entry is not None and entry["q"] is q:
                        del presence[ws][cid]
        else:
            self._json(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        if not self._gate(parsed.path, parsed.query) or self._login_routes(parsed):
            return
        try:
            body = self._read_json()
        except Exception:
            self._json(400, {"ok": False, "error": "invalid_json"})
            return
        if not isinstance(body, dict):
            self._json(400, {"ok": False, "error": "invalid_json"})
            return

        try:
            if STAFF.required(self.command, parsed.path, self.point) and not self._staff_gate(parsed.path, body):
                return
            if parsed.path.startswith("/api/staff/"):
                self._staff_routes(parsed.path, body)
                return
        except psycopg.Error as e:
            print(f"[staff] database error: {db_error_code(e)}", flush=True)
            self._json(503, staff.fail("ERROR", "ยังไม่ได้บันทึก ตรวจผู้ใช้งานไม่ได้ ถ้ารอไม่ได้ให้ใช้กระดาษก่อน"))
            return

        if parsed.path == "/api/bridge/heartbeat":
            if not self._check_bridge_token():
                self._json(401, {"ok": False, "error": "unauthorized"})
                return
            ws = (body.get("workstation_id") or "WS-REG-01").strip()
            reader = body.get("reader")
            with bridge_lock:
                bridges[ws] = {"reader": reader, "seen_at": time.time()}
            status = get_bridge_status(ws)
            broadcast(ws, "bridge_status", status)
            broadcast(ws, "bridge_status", status, triage_subscribers)
            broadcast(ws, "bridge_status", status, cards_subscribers)
            self._json(200, {"ok": True, "workstation_id": ws, "bridge": status})

        elif parsed.path == "/api/presence":
            ws = (body.get("workstation_id") or "WS-REG-01").strip()
            cid = str(body.get("client_id") or "")[:64]
            now = time.time()
            with sub_lock:
                entry = presence.get(ws, {}).get(cid)
                if entry is not None:
                    entry["visible"] = bool(body.get("visible")) and not body.get("leave")
                    entry["seen"] = now
                    if entry["visible"] and (body.get("activate") or not entry["activated"]):
                        entry["activated"] = now
                    if body.get("leave"):
                        entry["activated"] = 0.0
                front = front_page(ws)
            self._json(200, {"ok": entry is not None, "owner": front["view"] if front else None,
                             "mine": front is not None and front is entry, "pages": presence_counts(ws)})

        elif parsed.path in ("/api/tap", "/api/demo/tap"):
            if parsed.path == "/api/tap":
                if not self._check_bridge_token():
                    self._json(401, {"ok": False, "error": "unauthorized"})
                    return
            elif not DEMO_MODE:
                self._json(403, {"ok": False, "error": "demo_mode_disabled"})
                return

            ws = (body.get("workstation_id") or "WS-REG-01").strip()
            uid = (body.get("card_uid") or "").strip()
            reader = body.get("reader") or ("DEMO" if parsed.path == "/api/demo/tap" else "ACR122U")

            # Same reader, three kinds of page: one tap goes to exactly one page, so it can never open a
            # registration session behind the nurse's back or fill two screens at once.
            wanted = body.get("view") if parsed.path == "/api/demo/tap" else None
            wanted = wanted if wanted in ("cards", "triage", "registration") else None
            page = tap_target(ws, wanted)
            view = page["view"] if page else wanted
            if view == "cards":
                self._json(200, cards_tap(ws, uid, reader, page, body.get("prefix") or "N-"))
                return
            if view == "triage":
                self._json(200, triage_tap(ws, uid, reader, page))
                return
            try:
                res = db_rpc(
                    "select app.registration_open_session(%s, %s, %s, %s)",
                    (ws, uid, reader, 120),
                )
            except Exception as e:
                err_payload = {"ok": False, "card_uid": uid, "error": str(e)}
                deliver(page, "card_tap", err_payload)
                self._json(400, err_payload)
                return
            res["reader"] = reader
            deliver(page, "card_tap", res)
            self._json(200, res)

        elif parsed.path == "/api/lookup":
            raw_hn = body.get("hn", "")
            try:
                if hiwin.is_enabled():
                    norm_hn = db_rpc("select app_private.registration_normalize_hn(%s)", (raw_hn,)) or ""
                    if norm_hn and len(norm_hn) <= 12:
                        try:
                            visits = hiwin.lookup_today_visits(norm_hn)
                            with db.connect(DATABASE_URL) as conn:
                                hiwin.sync_visits_to_pg(conn, norm_hn, visits)
                        except Exception as he:
                            print(f"[hiwin] lookup failed: {he}", flush=True)
                            self._json(503, {
                                "ok": False,
                                "error": "hiwin_unreachable",
                                "message": "ติดต่อฐานสำรอง HiWin ไม่ได้ชั่วคราว กรุณาลองค้นหาใหม่",
                            })
                            return
                res = db_rpc(
                    "select app.registration_lookup_by_hn(%s)",
                    (raw_hn,),
                )
                if isinstance(res, dict):
                    res["source"] = "hiwin_ovst" if hiwin.is_enabled() else "local_demo"
                    res["zero_pii"] = hiwin.is_enabled()
                self._json(200, res)
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})

        elif parsed.path == "/api/bind":
            try:
                res = db_rpc(
                    "select app.registration_bind(%s::uuid, %s, %s, %s, %s, %s, %s)",
                    (
                        body.get("session_id"),
                        body.get("workstation_id") or "WS-REG-01",
                        body.get("hn", ""),
                        body.get("vn"),
                        body.get("identity_verified") is True,
                        body.get("idempotency_key") or str(uuid.uuid4()),
                        body.get("allow_pending_vn") is True,
                    ),
                )
                self._json(200, res)
            except psycopg.OperationalError as e:
                self._json(503, {"ok": False, "error": db_error_text(e), "unconfirmed": db.lost(e)})
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})

        elif parsed.path == "/api/correct":
            try:
                res = db_rpc(
                    "select app.registration_correct(%s::uuid, %s, %s, %s)",
                    (
                        body.get("encounter_id"),
                        body.get("hn", ""),
                        body.get("new_vn", ""),
                        body.get("reason", ""),
                    ),
                )
                self._json(200, res)
            except Exception as e:
                self._json(400, {"ok": False, "error": str(e)})

        elif parsed.path == "/api/cards/register":
            uid = (body.get("uid") or "").strip()
            label = body.get("label")
            prefix = (body.get("prefix") or "N-").strip() or "N-"
            note = body.get("note")
            try:
                level = card_level(body.get("level"))
            except ValueError:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "สีบัตรไม่ถูกต้อง"})
                return
            if len(prefix) > 20 or len(str(note or "")) > 200:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลที่ส่งยาวเกินกำหนด"})
                return
            res = cards_rpc("select app.card_register_level(%s, %s, %s, %s, %s::int)", (uid, label, prefix, note, level))
            if res.get("ok"):
                broadcast_cards_update()
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

        elif parsed.path == "/api/cards/toggle":
            try:
                card_id = str(uuid.UUID(body.get("card_id") or ""))
                active = body.get("active")
                if type(active) is not bool:
                    raise ValueError("active must be boolean")
                reason = body.get("reason")
                if len(str(reason or "")) > 200:
                    raise ValueError("reason too long")
            except (ValueError, TypeError, AttributeError) as e:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลไม่ถูกต้อง", "error": str(e)})
                return
            res = cards_rpc(
                "select app.card_set_active(%s::uuid, %s, %s, %s)",
                (card_id, active, body.get("force") is True, reason),
            )
            if res.get("ok"):
                broadcast_cards_update()
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

        elif parsed.path == "/api/cards/level":
            try:
                card_id, level = str(uuid.UUID(body.get("card_id") or "")), card_level(body["level"])
            except (KeyError, ValueError, TypeError, AttributeError) as e:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "สีบัตรไม่ถูกต้อง", "error": str(e)})
                return
            res = cards_rpc("select app.card_set_level(%s::uuid, %s::int)", (card_id, level))
            if res.get("ok"):
                broadcast_cards_update()
                broadcast_triage_update()
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

        elif parsed.path == "/api/cards/rename":
            try:
                card_id = str(uuid.UUID(body.get("card_id") or ""))
                label = (body.get("label") or "").strip()
                reason = body.get("reason")
                if not label or len(label) > 40 or len(str(reason or "")) > 200:
                    raise ValueError("invalid label or reason")
            except (ValueError, TypeError, AttributeError) as e:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "หมายเลขบัตรไม่ถูกต้อง", "error": str(e)})
                return
            res = cards_rpc("select app.card_rename(%s::uuid, %s, %s)", (card_id, label, reason))
            if res.get("ok"):
                broadcast_cards_update()
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

        elif parsed.path == "/api/triage/depart":
            ws = (body.get("workstation_id") or "").strip()
            uid = (body.get("card_uid") or "").strip()
            disp = (body.get("disposition") or "").strip()
            key = (body.get("idempotency_key") or "").strip() or str(uuid.uuid4())
            note = body.get("note")
            delay_reason = (body.get("delay_reason") or "").strip() or None
            try:
                if not ws or not uid or not disp:
                    raise ValueError("workstation_id, card_uid, and disposition are required")
                expected = str(uuid.UUID(body.get("expected_encounter_id") or ""))
                if len(str(note or "")) > 200:
                    raise ValueError("note too long")
            except (ValueError, TypeError, AttributeError) as e:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลไม่ถูกต้อง", "error": str(e)})
                return
            res = triage_rpc(
                "select app.triage_depart_by_card(%s, %s, %s, %s::uuid, %s, %s, %s)",
                (ws, uid, disp, expected, note, key, delay_reason),
            )
            if res.get("ok"):
                broadcast_triage_update()
                broadcast_cards_update()
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

        elif parsed.path == "/api/triage/undo-depart":
            ws = (body.get("workstation_id") or "").strip()
            uid = (body.get("card_uid") or "").strip()
            key = (body.get("idempotency_key") or "").strip() or str(uuid.uuid4())
            try:
                if not ws or not uid:
                    raise ValueError("workstation_id and card_uid are required")
                encounter_id = str(uuid.UUID(body.get("encounter_id") or ""))
            except (ValueError, TypeError, AttributeError) as e:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลไม่ถูกต้อง", "error": str(e)})
                return
            res = triage_rpc(
                "select app.triage_undo_depart(%s, %s::uuid, %s, %s)",
                (ws, encounter_id, uid, key),
            )
            if res.get("ok"):
                broadcast_triage_update()
                broadcast_cards_update()
            self._json(503 if res.get("outcome") in ("ERROR", "NOT_INSTALLED") else 200, res)

        elif parsed.path == "/api/triage/bind":
            ws = (body.get("workstation_id") or "WS-REG-01").strip()
            uid = (body.get("card_uid") or "").strip()
            hn = (body.get("hn") or "").strip()
            if not ws or not uid or not hn:
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "กรุณาระบุบัตรและ HN"})
                return
            expected = body.get("expected_encounter_id")
            try:
                expected = str(uuid.UUID(expected)) if expected else None
            except (ValueError, TypeError, AttributeError):
                self._json(400, {"ok": False, "outcome": "BAD_REQUEST", "message": "ข้อมูลที่ส่งไม่ถูกต้อง"})
                return
            try:
                sess = db_rpc(
                    "select app.registration_open_session(%s, %s, %s, %s)",
                    (ws, uid, "TRIAGE-INLINE", 120),
                )
                if not sess or not sess.get("ok"):
                    self._json(200, sess or {"ok": False, "outcome": "ERROR", "message": "ไม่สามารถเปิดรายการผูกบัตรได้"})
                    return
                if expected and (sess.get("encounter") or {}).get("id") != expected:
                    self._json(200, {"ok": False, "outcome": "STALE",
                                     "message": "บัตรใบนี้เปลี่ยนไปเป็นของผู้ป่วยรายอื่นแล้ว ยังไม่ได้ผูก กรุณาแตะบัตรใหม่"})
                    return
                res = db_rpc(
                    "select app.registration_bind(%s::uuid, %s, %s, %s, %s, %s, %s)",
                    (
                        sess["session_id"],
                        ws,
                        hn,
                        body.get("vn"),
                        body.get("identity_verified") is True,
                        body.get("idempotency_key") or str(uuid.uuid4()),
                        body.get("allow_pending_vn") is True,
                    ),
                )
                # Already bound before this request; a retry of the request that bound it still gets its own reply
                if sess.get("state") == "ALREADY_BOUND" and (not res.get("ok") or res.get("outcome") == "ALREADY_BOUND"):
                    res = {"ok": False, "outcome": "ALREADY_BOUND", "message": "บัตรนี้ผูก VN เรียบร้อยแล้ว"}
                if res and res.get("ok"):
                    broadcast_triage_update()
                self._json(200, res)
            except Exception as e:
                print(f"[triage/bind] error: {db_error_code(e)}", flush=True)
                self._json(400, {"ok": False, "outcome": "ERROR", "message": db_error_text(e) if isinstance(e, psycopg.OperationalError) else str(e)})

        elif parsed.path.startswith("/api/triage/"):
            self._triage_post(parsed.path, body)
        else:
            self._json(404, {"ok": False, "error": "not_found"})


def retention_loop() -> None:
    """ลบข้อมูลระบุตัวผู้ป่วยที่เกิน RETENTION_DAYS วัน (เก็บสรุปรายวันไม่มี HN ไว้) ทุก 6 ชั่วโมง"""
    time.sleep(60)
    while True:
        try:
            with db.connect(DATABASE_URL, autocommit=False) as conn:
                row = conn.execute("select app_private.purge_expired(%s)", (RETENTION_DAYS,)).fetchone()
                conn.commit()
            print(f"[retention] {json.dumps(row[0], ensure_ascii=False, default=str)}", flush=True)
        except psycopg.Error as e:
            print(f"[retention] failed: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        time.sleep(RETENTION_INTERVAL_SEC)


ER_METRICS_SQL = """
with win as (
  select
    ((%s::date)::timestamp at time zone 'Asia/Bangkok') as v_start,
    ((%s::date + 1)::timestamp at time zone 'Asia/Bangkok') as v_end
),
base as (
  select
    e.id,
    e.status,
    coalesce(e.current_acuity, 'unassigned') as esi,
    e.registration_status,
    e.arrived_at,
    e.arrived_time_quality,
    e.departed_at,
    case when e.status = 'open' then 'open' else coalesce(e.disposition, 'other') end as disp,
    coalesce(e.origin, 'unspecified') as origin,
    e.delay_reason,
    t.triaged_at,
    t.time_quality as triage_quality,
    case
      when t.triaged_at is not null then round(extract(epoch from (t.triaged_at - e.arrived_at)) / 60.0)::int
      else null
    end as raw_triage_min,
    case
      when e.departed_at is not null then round(extract(epoch from (e.departed_at - e.arrived_at)) / 60.0)::int
      else null
    end as raw_los_min,
    case
      when e.status = 'open' then greatest(0, round(extract(epoch from (clock_timestamp() - e.arrived_at)) / 60.0)::int)
      else null
    end as open_min
  from app.encounter e
  cross join win
  left join lateral (
    select r.triaged_at, r.time_quality
      from app.triage_record r
     where r.encounter_id = e.id
     order by r.seq asc
     limit 1
  ) t on true
  where e.current_location in ('er', 'triage')
    and e.merged_into is null
    and e.arrived_at >= win.v_start
    and e.arrived_at < win.v_end
),
valid_triage as (
  select * from base
   where raw_triage_min is not null
     and raw_triage_min >= 0
     and raw_triage_min <= 480
),
valid_los as (
  select * from base
   where raw_los_min is not null
     and raw_los_min >= 0
     and raw_los_min <= 1440
),
esi_levels(level) as (
  values ('ESI-1'), ('ESI-2'), ('ESI-3'), ('ESI-4'), ('ESI-5'), ('unassigned')
),
esi_agg as (
  select
    l.level,
    jsonb_build_object(
      'n', (select count(*)::int from base b where b.esi = l.level),
      'los', jsonb_build_object(
        'n', (select count(*)::int from valid_los v where v.esi = l.level),
        'med', (select round(percentile_cont(0.5) within group (order by raw_los_min))::int from valid_los v where v.esi = l.level),
        'p25', (select round(percentile_cont(0.25) within group (order by raw_los_min))::int from valid_los v where v.esi = l.level),
        'p75', (select round(percentile_cont(0.75) within group (order by raw_los_min))::int from valid_los v where v.esi = l.level),
        'p80', (select round(percentile_cont(0.8) within group (order by raw_los_min))::int from valid_los v where v.esi = l.level)
      )
    ) as obj
  from esi_levels l
),
purged as (
  select count(*)::int as n
    from app.er_daily_summary s
   where s.day >= %s::date and s.day <= %s::date
     and not exists (
       select 1 from base b
        where (b.arrived_at at time zone 'Asia/Bangkok')::date = s.day
     )
)
select jsonb_build_object(
  'ok', true,
  'from', %s::text,
  'until', %s::text,
  'purged_days', (select n from purged),
  'counts', jsonb_build_object(
    'total', (select count(*)::int from base),
    'closed', (select count(*)::int from base where status = 'closed'),
    'open', (select count(*)::int from base where status = 'open'),
    'bound', (select count(*)::int from base where registration_status = 'bound'),
    'pending_bind', (select count(*)::int from base where registration_status <> 'bound')
  ),
  'triage', jsonb_build_object(
    'n', (select count(*)::int from valid_triage),
    'med', (select round(percentile_cont(0.5) within group (order by raw_triage_min))::int from valid_triage),
    'p25', (select round(percentile_cont(0.25) within group (order by raw_triage_min))::int from valid_triage),
    'p75', (select round(percentile_cont(0.75) within group (order by raw_triage_min))::int from valid_triage),
    'p80', (select round(percentile_cont(0.8) within group (order by raw_triage_min))::int from valid_triage),
    'le5', (select count(*)::int from valid_triage where raw_triage_min <= 5),
    'le10', (select count(*)::int from valid_triage where raw_triage_min <= 10),
    'retro', (select count(*)::int from valid_triage where arrived_time_quality <> 'observed' or triage_quality <> 'observed')
  ),
  'los', jsonb_build_object(
    'n', (select count(*)::int from valid_los),
    'med', (select round(percentile_cont(0.5) within group (order by raw_los_min))::int from valid_los),
    'p25', (select round(percentile_cont(0.25) within group (order by raw_los_min))::int from valid_los),
    'p75', (select round(percentile_cont(0.75) within group (order by raw_los_min))::int from valid_los),
    'p80', (select round(percentile_cont(0.8) within group (order by raw_los_min))::int from valid_los),
    'le240', (select count(*)::int from valid_los where raw_los_min <= 240),
    'over2h', (select count(*)::int from valid_los where raw_los_min >= 120),
    'over4h', (select count(*)::int from valid_los where raw_los_min > 240),
    'open_over2h', (select count(*)::int from base where open_min >= 120)
  ),
  'by_esi', (select jsonb_object_agg(level, obj) from esi_agg),
  'by_disposition', jsonb_build_object(
    'discharge', (select count(*)::int from base where disp = 'discharge'),
    'admit', (select count(*)::int from base where disp = 'admit'),
    'refer', (select count(*)::int from base where disp = 'refer'),
    'opd', (select count(*)::int from base where disp = 'opd'),
    'lwbs', (select count(*)::int from base where disp = 'lwbs'),
    'dead', (select count(*)::int from base where disp = 'dead'),
    'other', (select count(*)::int from base where disp = 'other'),
    'open', (select count(*)::int from base where disp = 'open')
  ),
  'by_origin', jsonb_build_object(
    'walk_in', (select count(*)::int from base where origin = 'walk_in'),
    'opd', (select count(*)::int from base where origin = 'opd'),
    'other_unit', (select count(*)::int from base where origin = 'other_unit'),
    'other_hospital', (select count(*)::int from base where origin = 'other_hospital'),
    'unspecified', (select count(*)::int from base where origin = 'unspecified')
  ),
  'delay_reasons', jsonb_build_object(
    'wait_doctor', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_doctor'),
    'wait_lab_xray', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_lab_xray'),
    'wait_observe', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_observe'),
    'wait_bed', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_bed'),
    'wait_refer_accept', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_refer_accept'),
    'wait_refer', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_refer'),
    'wait_pharmacy', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_pharmacy'),
    'wait_relative', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'wait_relative'),
    'forgot_depart', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'forgot_depart'),
    'other', (select count(*)::int from valid_los where raw_los_min >= 120 and delay_reason = 'other')
  )
)
"""


def query_er_metrics(from_day: str, until_day: str) -> dict:
    with db.connect(DATABASE_URL, autocommit=False) as conn:
        conn.read_only = True
        with conn.cursor() as cur:
            cur.execute(ER_METRICS_SQL, (from_day, until_day, from_day, until_day, from_day, until_day))
            row = cur.fetchone()
            return row[0] if row and isinstance(row[0], dict) else {"ok": False}


if __name__ == "__main__":
    if "--check-hiwin" in sys.argv[1:]:
        ok, lines = hiwin.check_hiwin()
        print("\n".join(lines), flush=True)
        sys.exit(0 if ok else 1)
    if not DATABASE_URL:
        print("ERROR: DATABASE_URL is required", file=sys.stderr, flush=True)
        sys.exit(1)
    hiwin_mode = "ovst_readonly" if hiwin.is_enabled() else "local_demo"
    problems = AUTH.problems(real_hiwin=hiwin.is_enabled(), demo=DEMO_MODE,
                             sample=not hiwin.is_real()) + STAFF.problems(hiwin.is_real()) + origin_api.problems(ORIGIN_KEY)
    bed_problems = er_beds.problems(ER_BEDS)
    if problems:
        print("NYFlow Link ไม่เริ่มทำงาน ต้องแก้ค่าใน .env ก่อน:\n- " + "\n- ".join(problems), file=sys.stderr, flush=True)
        sys.exit(2)
    if "--check-config" in sys.argv[1:]:
        if bed_problems:
            print("ต้องแก้ค่าใน .env ก่อน:\n- " + "\n- ".join(bed_problems), file=sys.stderr, flush=True)
            sys.exit(2)
        print("ค่าใน .env ของ Link ใช้ได้", flush=True)
        sys.exit(0)
    if hiwin.is_real():
        try:
            demo_data = demo_patients_present()
        except psycopg.Error as e:
            print(f"ERROR: ตรวจฐาน Link ก่อนเริ่มไม่ได้ ({db_error_code(e)})", file=sys.stderr, flush=True)
            sys.exit(1)
        if demo_data:
            print("NYFlow Link ไม่เริ่มทำงาน: ฐานนี้มีผู้ป่วยสมมติจากโหมดสาธิต ห้ามใช้ร่วมกับ HiWin จริง\n"
                  "- ติดตั้งชุดใหม่ด้วย python3 setup.py --production (COMPOSE_PROJECT_NAME คนละชื่อ จะได้ฐานใหม่ที่ว่าง)", file=sys.stderr, flush=True)
            sys.exit(2)
    if bed_problems:  # an optional field must not take the ER page down
        ER_BEDS = ()
        print("WARNING: ไม่แสดงปุ่มเตียงที่หน้า ER จนกว่าจะแก้ค่าใน .env:\n- " + "\n- ".join(bed_problems), flush=True)
    if not AUTH.enabled:
        print("WARNING: ยังไม่ได้ตั้งรหัสประจำจุด (LINK_CODE_ER/LINK_CODE_REG) ทุกเครื่องเปิดหน้า Link ได้ ใช้ได้เฉพาะโหมดสาธิต", flush=True)
    print(f"NYCare Registration Link Server listening on 0.0.0.0:{PORT} (DEMO_MODE={DEMO_MODE}, HIWIN={hiwin_mode})", flush=True)
    if STAFF.enabled:
        try:
            if not STAFF.supervisors():
                print('WARNING: เปิดล็อกอินรายคนแล้วแต่ยังไม่มีหัวหน้าเวร ER จะบันทึกไม่ได้ เพิ่มด้วย: docker compose exec link-app python staff.py add <รหัส> "<ชื่อ>" --supervisor', flush=True)
        except psycopg.Error as e:
            print(f"WARNING: ตรวจบัญชีเจ้าหน้าที่ไม่ได้ ({db_error_code(e)}) รัน ./update.sh เพื่อติดตั้ง 11_staff_login.sql", flush=True)
    if RETENTION_DAYS > 0:
        if RETENTION_DAYS < 30:
            print("NYFlow Link ไม่เริ่มทำงาน: LINK_RETENTION_DAYS ต้องเป็น 0 (ไม่ลบ) หรืออย่างน้อย 30", file=sys.stderr, flush=True)
            sys.exit(2)
        threading.Thread(target=retention_loop, name="retention", daemon=True).start()
    origin_api.start(ORIGIN_KEY, lambda: db_rpc("select app.er_summary(null, 'all')", ()), metrics=query_er_metrics)
    ThreadingHTTPServer.request_queue_size = 128  # the default 5 drops connections when many screens call at once
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
