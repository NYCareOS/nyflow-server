"""Tap routing test: a hidden, cached or stale card-management page must not take NFC taps.
Run ONLY against a throwaway instance with synthetic data.

usage: BRIDGE_TOKEN=... python3 scripts/test_tap_routing.py http://127.0.0.1:18787
"""
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

BASE = sys.argv[1].rstrip("/")
TOKEN = os.environ["BRIDGE_TOKEN"]
passed = 0


def check(name, cond, info=""):
    global passed
    if not cond:
        raise SystemExit(f"FAIL {name}: {info}")
    passed += 1
    print("PASS", name)


def post(path, payload, headers=None):
    r = urllib.request.Request(BASE + path, data=json.dumps(payload).encode(),
                               headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read())


class Page:
    """One open browser page: an SSE connection plus its presence heartbeats."""

    def __init__(self, ws, view):
        self.ws, self.view, self.cid = ws, view, uuid.uuid4().hex
        self.resp = None
        ready = threading.Event()

        def run():
            try:
                self.resp = urllib.request.urlopen(
                    f"{BASE}/api/events?ws={ws}&view={view}&cid={self.cid}", timeout=60)
                ready.set()
                for _ in self.resp:
                    pass
            except Exception:
                ready.set()

        threading.Thread(target=run, daemon=True).start()
        ready.wait(5)
        time.sleep(0.2)

    def beat(self, visible=True, activate=False):
        return post("/api/presence", {"workstation_id": self.ws, "client_id": self.cid, "view": self.view,
                                      "visible": visible, "activate": activate})

    def close(self):
        try:
            self.resp.fp.raw._sock.close()
        except Exception:
            self.resp.close()


def tap(ws):
    return post("/api/tap", {"workstation_id": ws, "card_uid": uuid.uuid4().hex[:8].upper(), "reader": "TEST"},
                {"X-Bridge-Token": TOKEN})


def ws_name():
    return "WS-ROUTE-" + uuid.uuid4().hex[:6]


# 1. The bug from 21 Dec: cards page left open in the background, staff now on triage.
ws = ws_name()
cards, triage = Page(ws, "cards"), Page(ws, "triage")
cards.beat(True, True)
time.sleep(0.05)
cards.beat(False)            # switched away (tab hidden / navigated)
triage.beat(True, True)
check("hidden cards page does not take the tap", tap(ws).get("state") == "TRIAGE_CARD")

# 2. Ghost connection from an old/cached page that never reports (no heartbeat at all).
ws = ws_name()
ghost, triage = Page(ws, "cards"), Page(ws, "triage")
triage.beat(True, True)
check("silent ghost cards connection does not take the tap", tap(ws).get("state") == "TRIAGE_CARD")
r = triage.beat(True)
check("triage sees itself as owner (no warning)", r.get("owner") == "triage", r)

# 3. Cards page brought to front after triage: cards takes the tap and triage is told why.
cards = Page(ws, "cards")
cards.beat(True, True)
check("cards page in front takes the tap", tap(ws).get("state") == "CARD_SCAN")
r = triage.beat(True)
check("triage is warned that cards owns the reader", r.get("owner") == "cards", r)

# 4. Back to triage (focus): triage takes the tap again without closing the cards tab.
time.sleep(0.05)
triage.beat(True, True)
check("triage regains the reader on focus", tap(ws).get("state") == "TRIAGE_CARD")

# 5. A cards page that stops reporting (frozen in bfcache) expires.
ws = ws_name()
cards, triage = Page(ws, "cards"), Page(ws, "triage")
cards.beat(True, True)
check("cards in front before expiry", tap(ws).get("state") == "CARD_SCAN")
print("  waiting 13 s for the stale-page timeout ...")
time.sleep(13)
check("stale cards page loses the reader", tap(ws).get("state") == "TRIAGE_CARD")

# 6. Cards as the only page on the workstation (no heartbeat yet) still works as before.
ws = ws_name()
only = Page(ws, "cards")
check("cards-only workstation still registers cards", tap(ws).get("state") == "CARD_SCAN")

# 7. Registration page is not affected by a background cards page.
ws = ws_name()
cards, reg = Page(ws, "cards"), Page(ws, "")
reg.beat(True, True)
res = tap(ws)
check("registration page gets the tap, not hidden cards", res.get("state") != "CARD_SCAN" and "card_uid" in json.dumps(res), res)

# 8. A cards page closed while in front: even if a proxy keeps its socket open
#    (Docker Desktop, some tunnels), it stops reporting and loses the reader.
ws = ws_name()
cards, triage = Page(ws, "cards"), Page(ws, "triage")
cards.beat(True, True)
cards.close()
time.sleep(13)
r = triage.beat(True)
print("  info: cards connections still counted =", r.get("pages", {}).get("cards"))
check("closed cards page loses the reader even if its socket lingers", tap(ws).get("state") == "TRIAGE_CARD", r)

# 9. pagehide beacon (leave=true) drops the page at once.
ws = ws_name()
cards, triage = Page(ws, "cards"), Page(ws, "triage")
cards.beat(True, True)
post("/api/presence", {"workstation_id": ws, "client_id": cards.cid, "view": "cards", "visible": False, "leave": True})
check("pagehide beacon releases the reader", tap(ws).get("state") == "TRIAGE_CARD")

print(f"\nALL {passed} CHECKS PASSED")
