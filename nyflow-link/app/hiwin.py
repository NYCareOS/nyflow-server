"""Read-only HiWin replica lookup (ovst only, Zero-PII) for NYFlow Link."""
from __future__ import annotations

import os
import threading
import time
from datetime import datetime, timezone, timedelta
from typing import Any

BKK = timezone(timedelta(hours=7))

CLINIC_LABELS = {
    "10100": "OPD ทั่วไป",
    "20100": "ฉุกเฉิน ER",
    "z0200": "หน่วยไตเทียม",
    "40100": "ทันตกรรม",
    "c0100": "คลินิกพิเศษ NCD",
    "z0300": "Wellness Center",
    "x0100": "สุขภาพจิต",
    "u0100": "คลินิก U/S",
    "a0100": "กายภาพบำบัด",
}


def get_config() -> dict[str, Any]:
    return {
        "host": (os.environ.get("LINK_HIWIN_HOST") or "").strip(),
        "port": int((os.environ.get("LINK_HIWIN_PORT") or "3306").strip()),
        "database": (os.environ.get("LINK_HIWIN_DB") or "").strip(),
        "user": (os.environ.get("LINK_HIWIN_USER") or "").strip(),
        "password": os.environ.get("LINK_HIWIN_PASSWORD") or "",
    }


def is_enabled() -> bool:
    return bool(get_config()["host"])


def is_real() -> bool:
    """False for the synthetic database container of this suite, which compose names "sample"."""
    return is_enabled() and get_config()["host"].lower() != "sample"


def _connect():
    import pymysql

    cfg = get_config()
    if not cfg["host"] or not cfg["database"] or not cfg["user"]:
        raise RuntimeError("LINK_HIWIN_HOST, LINK_HIWIN_DB, and LINK_HIWIN_USER are required")
    return pymysql.connect(
        host=cfg["host"],
        port=cfg["port"],
        user=cfg["user"],
        password=cfg["password"],
        database=cfg["database"],
        charset="utf8mb4",
        connect_timeout=5,
        read_timeout=5,
        write_timeout=5,
        autocommit=True,
        cursorclass=pymysql.cursors.DictCursor,
    )


def map_clinic(cln: Any) -> tuple[str, str]:
    code = str(cln or "").strip()
    label = CLINIC_LABELS.get(code, f"คลินิก {code}" if code else "OPD")
    visit_type = "ER" if code == "20100" else "OPD"
    return label, visit_type


def _format_dt(val: Any) -> str | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        dt = val if val.tzinfo else val.replace(tzinfo=BKK)
        return dt.isoformat()
    return str(val)


def lookup_today_visits(normalized_hn: str) -> list[dict[str, Any]]:
    """Query today's visits for one HN from HiWin replica ovst (Zero-PII)."""
    digits = "".join(ch for ch in (normalized_hn or "") if ch.isdigit())
    if not digits:
        return []
    hn_int = int(digits)

    sql = (
        "SELECT vn, hn, vstdttm, cln "
        "FROM ovst "
        "WHERE hn = %s "
        "  AND vstdttm >= CURDATE() "
        "  AND vstdttm < CURDATE() + INTERVAL 1 DAY "
        "ORDER BY vstdttm DESC, vn DESC "
        "LIMIT 10"
    )
    conn = _connect()
    try:
        with conn.cursor() as cur:
            cur.execute(sql, (hn_int,))
            rows = cur.fetchall()
    finally:
        conn.close()

    visits: list[dict[str, Any]] = []
    for row in rows:
        vn = str(row.get("vn") or "").strip()
        if not vn:
            continue
        service_point, visit_type = map_clinic(row.get("cln"))
        visits.append(
            {
                "vn": vn,
                "hn": normalized_hn,
                "service_point": service_point,
                "visit_type": visit_type,
                "registered_at": _format_dt(row.get("vstdttm")),
            }
        )
    return visits


def lookup_recent_er_visits(minutes: int = 120) -> dict[str, list[dict[str, Any]]]:
    """ER visits opened in the last `minutes` on the HiWin replica, grouped by HN (Zero-PII)."""
    minutes = max(15, min(int(minutes), 720))
    sql = (
        "SELECT vn, hn, vstdttm, cln "
        "FROM ovst "
        "WHERE cln = '20100' "
        "  AND vstdttm >= NOW() - INTERVAL %s MINUTE "
        "ORDER BY vstdttm DESC, vn DESC "
        "LIMIT 40"
    )
    conn = _connect()
    try:
        with conn.cursor() as cur:
            cur.execute(sql, (minutes,))
            rows = cur.fetchall()
    finally:
        conn.close()

    by_hn: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        vn = str(row.get("vn") or "").strip()
        hn = "".join(ch for ch in str(row.get("hn") or "") if ch.isdigit())
        if not vn or not hn or len(hn) > 12:
            continue
        service_point, visit_type = map_clinic(row.get("cln"))
        by_hn.setdefault(hn, []).append(
            {
                "vn": vn,
                "hn": hn,
                "service_point": service_point,
                "visit_type": visit_type,
                "registered_at": _format_dt(row.get("vstdttm")),
            }
        )
    return by_hn


def _replica_lag(cur) -> int | None:
    """Seconds behind the primary; None = unknown (no permission or not a replica), -1 = replication stopped."""
    try:
        cur.execute("SHOW SLAVE STATUS")
        rows = cur.fetchall()
    except Exception as e:
        if e.args and e.args[0] in (2006, 2013):  # connection lost, not a missing permission
            raise
        return None
    if not rows:
        return None
    secs = [r.get("Seconds_Behind_Master") for r in rows]
    return -1 if any(s in (None, "") for s in secs) else max(int(s) for s in secs)


class Watch:
    """HiWin status for the page badge. Reads one time value (no HN/VN) at most once a minute, whatever
    the number of open screens, and in the background so /api/health never waits for HiWin."""

    EVERY_SEC = 60
    TRUST_SEC = 180  # an older result must not be shown as the present state

    def __init__(self):
        self._lock = threading.Lock()
        self._busy = False
        self._started = self._ended = None  # monotonic
        self._failed = False
        self._ok_at = self._latest = self._lag = None

    def check(self) -> None:
        code = None
        try:
            conn = _connect()
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT MAX(vstdttm) AS t FROM ovst "
                                "WHERE vstdttm >= CURDATE() - INTERVAL 1 DAY AND vstdttm < NOW() + INTERVAL 5 MINUTE")
                    latest = (cur.fetchone() or {}).get("t")
                    lag = _replica_lag(cur)
            finally:
                conn.close()
        except Exception as e:  # log the code only: the message can hold the host and account
            code = e.args[0] if e.args and isinstance(e.args[0], int) else type(e).__name__
        with self._lock:
            if bool(code) != self._failed:
                print(f"[hiwin] status check {'failed: ' + str(code) if code else 'recovered'}", flush=True)
            self._failed, self._ended = bool(code), time.monotonic()
            if not code:
                self._ok_at, self._latest, self._lag = datetime.now(BKK), latest, lag

    def _run(self) -> None:
        try:
            self.check()
        finally:
            self._busy = False

    def view(self) -> dict[str, Any]:
        now = datetime.now(BKK)
        out = {"state": "off", "at": None, "now": f"{now:%Y-%m-%d %H:%M}", "demo": is_enabled() and not is_real()}
        if not is_enabled():
            return out
        with self._lock:
            mono = time.monotonic()
            if not self._busy and (self._started is None or mono - self._started >= self.EVERY_SEC):
                self._busy, self._started = True, mono
                threading.Thread(target=self._run, name="hiwin-status", daemon=True).start()
            if self._ended is None or mono - self._ended > self.TRUST_SEC:
                return {**out, "state": "waiting"}
            at = self._ok_at
            if self._failed:
                state = "down"
            elif self._late(now):
                state, at = "late", self._latest
            else:
                state = "ok"
            return {**out, "state": state, "at": f"{at:%Y-%m-%d %H:%M}" if at else None}

    def _late(self, now: datetime) -> bool:
        """Same rule as Insight health.mjs: trust the replica delay when known, else the age of the newest visit."""
        def minutes(name: str, default: int) -> int:
            return int(os.environ.get(name) or default)

        if self._lag is not None:
            return self._lag < 0 or self._lag > minutes("REPLICA_LAG_MINUTES", 15) * 60
        if self._latest is None:
            return True
        age = (now.replace(tzinfo=None) - self._latest).total_seconds() // 60
        return age > (minutes("STALE_DAY_MINUTES", 30) if 8 <= now.hour < 16 else minutes("STALE_NIGHT_MINUTES", 120))


WATCH = Watch()


def sync_visits_to_pg(pg_conn, normalized_hn: str, visits: list[dict[str, Any]]) -> None:
    """Cache today's Zero-PII visit metadata in link-db so existing RPCs bind cleanly."""
    if not visits:
        return
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO app.his_patient (hn, title, first_name, last_name, birthdate, sex, updated_at)
            VALUES (%s, '', %s, '(ตรวจชื่อบน HI7)', NULL, 'unknown', now())
            ON CONFLICT (hn) DO UPDATE
              SET first_name = EXCLUDED.first_name,
                  last_name = EXCLUDED.last_name,
                  birthdate = NULL,
                  updated_at = now()
            """,
            (normalized_hn, f"HN {normalized_hn}"),
        )
        for v in visits:
            cur.execute(
                """
                INSERT INTO app.his_visit (vn, hn, service_point, visit_type, registered_at)
                VALUES (%s, %s, %s, %s, COALESCE(%s::timestamptz, now()))
                ON CONFLICT (vn) DO UPDATE
                  SET hn = EXCLUDED.hn,
                      service_point = EXCLUDED.service_point,
                      visit_type = EXCLUDED.visit_type,
                      registered_at = EXCLUDED.registered_at
                """,
                (v["vn"], normalized_hn, v["service_point"], v["visit_type"], v["registered_at"]),
            )
    pg_conn.commit()


SAFE_GRANTS = {
    "USAGE",
    "SELECT",
    "SHOW VIEW",
    "REPLICATION CLIENT",
    "BINLOG MONITOR",
    "SLAVE MONITOR",
    "REPLICA MONITOR",
}


def _unsafe_grants(lines: list[str]) -> list[str]:
    import re

    bad: set[str] = set()
    for raw in lines:
        s = str(raw or "").strip()
        if not s or re.match(r"^REVOKE\s+", s, re.I):
            continue
        cleaned = re.sub(r"\([^)]*\)", "", s)
        m = re.match(r"^GRANT\s+(.+?)\s+ON\s+", cleaned, re.I)
        if not m:
            bad.add("ROLE")
            continue
        for priv in (p.strip().upper() for p in m.group(1).split(",")):
            if priv not in SAFE_GRANTS:
                bad.add(priv if re.match(r"^[A-Z_ ]+$", priv) else "ROLE")
        if re.search(r"WITH\s+GRANT\s+OPTION", s, re.I):
            bad.add("GRANT OPTION")
    return sorted(bad)


def check_hiwin() -> tuple[bool, list[str]]:
    """Run CLI diagnostics for IT before enabling live HiWin ovst lookup."""
    lines: list[str] = []
    if not is_enabled():
        return False, ["ยังไม่ได้ตั้งค่า LINK_HIWIN_HOST ใน .env"]
    try:
        conn = _connect()
    except Exception as e:
        return False, [f"เชื่อมต่อฐานสำรอง HiWin ไม่ได้: {e}"]

    try:
        with conn.cursor() as cur:
            cur.execute("SHOW GRANTS FOR CURRENT_USER")
            grant_lines = [str(next(iter(r.values()))) for r in cur.fetchall() if r]
            bad = _unsafe_grants(grant_lines)
            if bad:
                return False, [f"บัญชีนี้มีสิทธิ์เกินอ่านอย่างเดียว ({', '.join(bad)}) กรุณาจำกัดเหลือเฉพาะ SELECT"]

            cur.execute("SELECT @@read_only AS ro")
            ro_row = cur.fetchone() or {}
            is_ro = bool(int(ro_row.get("ro") or 0))
            lines.append("บัญชีอ่านอย่างเดียว (LINK_HIWIN): ผ่าน (ตรวจ SHOW GRANTS แล้ว)")
            lines.append(f"ฐานตั้งเป็น read_only: {'ใช่' if is_ro else 'ไม่ใช่ (โปรดยืนยันว่าเป็นฐานสำรอง)'}")

            cur.execute("SELECT vn, hn, vstdttm, cln FROM ovst LIMIT 1")
            cur.fetchone()
            lines.append("อ่านตาราง ovst (vn, hn, vstdttm, cln): ผ่าน (Zero-PII)")

            cur.execute(
                "SELECT COUNT(*) AS cnt FROM ovst "
                "WHERE vstdttm >= CURDATE() AND vstdttm < CURDATE() + INTERVAL 1 DAY"
            )
            cnt_row = cur.fetchone() or {}
            lines.append(f"จำนวน Visit วันนี้ใน ovst: {cnt_row.get('cnt', 0)} รายการ")

            has_hn_idx = False
            try:
                cur.execute("SHOW INDEX FROM ovst")
                for idx in cur.fetchall():
                    if str(idx.get("Column_name") or "").lower() == "hn" and int(idx.get("Seq_in_index") or 0) == 1:
                        has_hn_idx = True
                        break
                lines.append(f"ดัชนี HN ใน ovst: {'มี' if has_hn_idx else 'ไม่มี (อาจค้นหาช้า)'}")
            except Exception:
                lines.append("ดัชนี HN ใน ovst: ตรวจสอบไม่ได้ (ovst อาจเป็น VIEW)")
        return True, lines
    except Exception as e:
        lines.append(f"ตรวจสิทธิ์ไม่ผ่าน: {e}")
        return False, lines
    finally:
        conn.close()
