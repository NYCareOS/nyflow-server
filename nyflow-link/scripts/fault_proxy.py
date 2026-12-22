"""Test-only proxy in front of a throwaway Link: loses replies, cuts the network, delays, and serves the triage or
registration page with one guard removed. Also hosts the browser scenarios at /__run. Never use in front of a real Link.

usage: python3 scripts/fault_proxy.py http://127.0.0.1:18787 18790
Faults: POST /__fault {"path": "/api/triage/record", "mode": "drop_reply|refuse|delay", "times": 1, "seconds": 1.5}
"""
import http.client
import json
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

UP = urlparse(sys.argv[1])
ROOT = Path(__file__).resolve().parents[1]
CASES = Path(__file__).with_name("ui_guards.js")
faults, lock, results = [], threading.Lock(), {}
RUN = b"""<!doctype html><meta charset=utf-8><title>UI guards</title><pre id=o>running</pre><div id=f></div><script src=/__cases.js></script>"""


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, body, ctype="application/json", code=200, extra=()):
        self.send_response(code)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def go(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        u = urlparse(self.path)
        if u.path == "/__run":
            return self.reply(RUN, "text/html")
        if u.path == "/__cases.js":
            return self.reply(CASES.read_bytes(), "application/javascript")
        if u.path == "/__result":
            if self.command == "POST":
                results.update(json.loads(body))
            return self.reply(json.dumps(results, ensure_ascii=False).encode())
        if u.path == "/__fault":
            with lock:
                faults[:] = [json.loads(body)] if body and body != b"null" else []
            return self.reply(b"{}")
        if u.path in ("/", "/triage") and "cut" in parse_qs(u.query):
            if u.path == "/":  # the registration page lives inside server.py
                with urllib.request.urlopen(f"http://{UP.netloc}/", timeout=10) as r:
                    text = r.read().decode()
            else:
                text = (ROOT / "app/triage.html").read_text()
            for old, new in json.loads(parse_qs(u.query)["cut"][0]):
                if text.count(old) != 1:
                    return self.reply(f"guard text found {text.count(old)} times: {old}".encode(), "text/plain", 500)
                text = text.replace(old, new)
            return self.reply(text.encode(), "text/html")
        with lock:
            f = next((x for x in faults if x["path"] == u.path), None)
            if f:
                f["times"] -= 1
                if f["times"] <= 0:
                    faults.remove(f)
        mode = f and f["mode"]
        if mode == "refuse":
            return self.connection.close()
        if mode == "delay":
            time.sleep(f["seconds"])
        c = http.client.HTTPConnection(UP.hostname, UP.port, timeout=None if u.path == "/api/events" else 30)
        try:
            c.request(self.command, self.path, body or None, {k: v for k, v in self.headers.items() if k.lower() not in ("host", "connection", "accept-encoding")})
            r = c.getresponse()
            if mode == "drop_reply":
                r.read()
                self.close_connection = True
                return self.connection.close()
            if u.path != "/api/events":
                return self.reply(r.read(), r.getheader("Content-Type", "text/plain").split(";")[0], r.status,
                                  [(k, v) for k, v in r.getheaders() if k in ("Set-Cookie", "X-Staff-Required", "X-Login-Required", "Location")])
            self.send_response(r.status)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            while chunk := r.read1(4096):
                self.wfile.write(chunk)
                self.wfile.flush()
        except OSError:
            self.close_connection = True
        finally:
            c.close()

    do_GET = do_POST = go


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), H).serve_forever()
