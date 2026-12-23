"""Read-only HiWin replica lookup (ovst only, Zero-PII) for NYFlow Link."""
from __future__ import annotations

import os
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
