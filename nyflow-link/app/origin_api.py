"""Internal counts for the Dashboard: how many of today's ER cases came from where (/api/triage/origin).

A separate small server on a port that compose does not publish. It answers one path with five numbers for
today and nothing else: no HN, VN, card, time or staff name. It stays off until INTERNAL_ORIGIN_KEY is set.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import hmac
import json
import re
import threading

ORIGINS = ("walk_in", "opd", "other_unit", "other_hospital")
PORT = 8791


def problems(key: str) -> list[str]:
    ok = not key or re.fullmatch(r"[A-Za-z0-9_-]{32,128}", key)
    return [] if ok else ["INTERNAL_ORIGIN_KEY ต้องเป็นตัวอักษรอังกฤษ ตัวเลข - หรือ _ ยาว 32-128 ตัว (รัน python3 setup.py)"]


def allowed(header: str | None, key: str) -> bool:
    want = hashlib.sha256(("Bearer " + key).encode()).digest()
    return bool(key) and hmac.compare_digest(hashlib.sha256((header or "").encode("utf-8", "replace")).digest(), want)


def counts(summary: dict) -> dict:
    """Pick the five numbers by name, so that a field added to the summary later never leaks out here."""
    return {"date": summary["date"], "by_origin": {k: int(summary["by_origin"][k]) for k in (*ORIGINS, "unspecified")}}


def make_server(key: str, today, port: int = PORT) -> ThreadingHTTPServer:
    """today() returns the ER summary of today or {"ok": False}."""
    class Handler(BaseHTTPRequestHandler):
        timeout = 5
        server_version, sys_version = "NYFlow", ""

        def log_message(self, *args):
            pass

        def do_GET(self):
            if not allowed(self.headers.get("Authorization"), key):
                return self._json(401, {"ok": False})
            if self.path != "/er-origin":
                return self._json(404, {"ok": False})
            try:
                res = today()
                out = counts(res) if res.get("ok") else None
            except Exception as e:
                print(f"[origin] {type(e).__name__}", flush=True)
                out = None
            self._json(200 if out else 503, out or {"ok": False})

        def _json(self, code, body):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    return ThreadingHTTPServer(("0.0.0.0", port), Handler)


def start(key: str, today) -> None:
    if key:
        threading.Thread(target=make_server(key, today).serve_forever, name="er-origin", daemon=True).start()
