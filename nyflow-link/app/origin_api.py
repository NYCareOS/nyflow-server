"""Internal aggregate endpoints for the Dashboard (no HN, VN, card, bed, timestamp, or staff name).

Runs on a separate small server on an internal Docker port (8791) that compose does not publish.
It stays off until INTERNAL_ORIGIN_KEY is set.
- GET /er-origin: five origin counts for today (used by /overview and /details)
- GET /er-metrics[?from=YYYY-MM-DD&until=YYYY-MM-DD]: ER triage time (from HiWin registration) & ED LOS aggregate stats (used by /journey#er)
"""
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import hashlib
import hmac
import json
import re
import threading

ORIGINS = ("walk_in", "opd", "other_unit", "other_hospital")
ESIS = ("ESI-1", "ESI-2", "ESI-3", "ESI-4", "ESI-5", "unassigned")
DISPOSITIONS = ("discharge", "admit", "refer", "opd", "lwbs", "dead", "other", "open")
DELAY_REASONS = (
    "wait_doctor", "wait_lab_xray", "wait_observe", "wait_bed",
    "wait_refer_accept", "wait_refer", "wait_pharmacy", "wait_relative", "forgot_depart", "other",
)
PORT = 8791
MIN_DAY = date(2020, 1, 1)
MAX_SPAN_DAYS = 31
BANGKOK = timezone(timedelta(hours=7))


def thai_today() -> str:
    return datetime.now(BANGKOK).date().isoformat()


def problems(key: str) -> list[str]:
    ok = not key or re.fullmatch(r"[A-Za-z0-9_-]{32,128}", key)
    return [] if ok else ["INTERNAL_ORIGIN_KEY ต้องเป็นตัวอักษรอังกฤษ ตัวเลข - หรือ _ ยาว 32-128 ตัว (รัน python3 setup.py)"]


def allowed(header: str | None, key: str) -> bool:
    want = hashlib.sha256(("Bearer " + key).encode()).digest()
    return bool(key) and hmac.compare_digest(hashlib.sha256((header or "").encode("utf-8", "replace")).digest(), want)


def counts(summary: dict) -> dict:
    """Pick the five numbers by name, so that a field added to the summary later never leaks out here."""
    return {"date": summary["date"], "by_origin": {k: int(summary["by_origin"][k]) for k in (*ORIGINS, "unspecified")}}


def parse_date_range(query: str, today_str: str | None = None) -> tuple[str, str] | None:
    """Parse optional ?from=YYYY-MM-DD&until=YYYY-MM-DD (inclusive, max 31 days). None if invalid."""
    qs = parse_qs(query, keep_blank_values=True)
    f_vals = qs.get("from")
    u_vals = qs.get("until")
    if not f_vals and not u_vals:
        d = today_str or thai_today()
        return (d, d)
    if not f_vals or not u_vals or len(f_vals) != 1 or len(u_vals) != 1:
        return None
    f_str, u_str = f_vals[0].strip(), u_vals[0].strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", f_str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", u_str):
        return None
    try:
        d_from = date.fromisoformat(f_str)
        d_until = date.fromisoformat(u_str)
    except ValueError:
        return None
    if d_from < MIN_DAY or d_until < d_from or (d_until - d_from).days >= MAX_SPAN_DAYS:
        return None
    return (f_str, u_str)


def _opt_int(val) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    return int(val)


def _timing(d: dict) -> dict:
    return {
        "n": int(d["n"]),
        "med": _opt_int(d.get("med")),
        "p25": _opt_int(d.get("p25")),
        "p75": _opt_int(d.get("p75")),
        "p80": _opt_int(d.get("p80")),
    }


def metrics_out(raw: dict) -> dict:
    """Strict allowlist of aggregate ER triage & LOS metrics; strips any extra or unexpected keys."""
    c = raw["counts"]
    tr = raw["triage"]
    lo = raw["los"]
    by_esi = raw["by_esi"]
    by_disp = raw["by_disposition"]
    by_org = raw["by_origin"]
    delays = raw["delay_reasons"]
    return {
        "from": str(raw["from"]),
        "until": str(raw["until"]),
        "purged_days": int(raw.get("purged_days", 0)),
        "counts": {
            "total": int(c["total"]),
            "closed": int(c["closed"]),
            "open": int(c["open"]),
            "bound": int(c["bound"]),
            "pending_bind": int(c["pending_bind"]),
        },
        "triage": {
            **_timing(tr),
            "le5": int(tr["le5"]),
            "le10": int(tr["le10"]),
            "retro": int(tr["retro"]),
        },
        "los": {
            **_timing(lo),
            "le240": int(lo["le240"]),
            "over2h": int(lo["over2h"]),
            "over4h": int(lo["over4h"]),
            "open_over2h": int(lo["open_over2h"]),
        },
        "by_esi": {
            k: {"n": int(by_esi[k]["n"]), "los": _timing(by_esi[k]["los"])}
            for k in ESIS
        },
        "by_disposition": {k: int(by_disp[k]) for k in DISPOSITIONS},
        "by_origin": {k: int(by_org[k]) for k in (*ORIGINS, "unspecified")},
        "delay_reasons": {k: int(delays[k]) for k in DELAY_REASONS},
    }


def make_server(key: str, today, port: int = PORT, metrics=None, today_date=thai_today) -> ThreadingHTTPServer:
    """today() returns the ER summary of today or {"ok": False}; metrics(from_day, until_day) returns ER timing stats."""
    class Handler(BaseHTTPRequestHandler):
        timeout = 5
        server_version, sys_version = "NYFlow", ""

        def log_message(self, *args):
            pass

        def do_GET(self):
            if not allowed(self.headers.get("Authorization"), key):
                return self._json(401, {"ok": False})
            parts = urlsplit(self.path)
            if parts.path == "/er-origin" and not parts.query:
                try:
                    res = today()
                    out = counts(res) if res.get("ok") else None
                except Exception as e:
                    print(f"[origin] {type(e).__name__}", flush=True)
                    out = None
                return self._json(200 if out else 503, out or {"ok": False})
            if parts.path == "/er-metrics" and metrics is not None:
                span = parse_date_range(parts.query, today_date())
                if span is None:
                    return self._json(400, {"ok": False})
                try:
                    res = metrics(span[0], span[1])
                    out = metrics_out(res) if isinstance(res, dict) and res.get("ok") else None
                except Exception as e:
                    print(f"[origin-metrics] {type(e).__name__}", flush=True)
                    out = None
                return self._json(200 if out else 503, out or {"ok": False})
            return self._json(404, {"ok": False})

        def _json(self, code, body):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    return ThreadingHTTPServer(("0.0.0.0", port), Handler)


def start(key: str, today, metrics=None) -> None:
    if key:
        threading.Thread(target=make_server(key, today, metrics=metrics).serve_forever, name="er-origin", daemon=True).start()
