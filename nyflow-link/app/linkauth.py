"""Point-code login and workstation allowlist for NYFlow Link.

Each point (ER, registration) has its own code. A correct code gives the browser a
signed 12-hour cookie for that point only. LINK_ALLOWED_IPS limits which machines
may open the pages at all. Bridge calls keep using X-Bridge-Token.

Behind the HTTPS gateway the TCP peer is the gateway, so the real address comes from X-Real-IP.
It is trusted only together with the shared LINK_GATEWAY_KEY.
"""
import hashlib
import hmac
import html
import ipaddress
import threading
import time
from urllib.parse import parse_qs

WEAK_TOKENS = {"", "dev-bridge-token-change-me"}
COOKIE = "nyl"
TTL_S = 12 * 3600
MAX_FAILS, FAIL_WINDOW_S = 5, 300

POINT_NAMES = {"er": "ห้องฉุกเฉิน (ER)", "reg": "ห้องบัตร"}
HOME = {"er": "/triage", "reg": "/"}
# Paths that need no cookie: login itself, health for Docker, and bridge calls that carry their own token.
PUBLIC = {"/login", "/logout", "/auth.js", "/presence.js", "/staff.js", "/hiwin.js", "/api/health", "/api/bridge/heartbeat", "/api/tap"}
ER_PATHS = {"/triage", "/er-summary", "/staff"}
ER_PREFIXES = ("/api/triage/", "/api/er/", "/api/staff/")
ANY_POINT = {"/api/staff/me", "/api/lookup"}  # both the ER page and the registration page search HN
REG_PATHS = {"/", "/api/bind", "/api/correct"}


def bridge_token_ok(expected: str, given: str) -> bool:
    if expected in WEAK_TOKENS:
        return False
    return hmac.compare_digest(given.encode("utf-8"), expected.encode("utf-8"))


def required_point(path: str) -> str | None:
    """None = public, "er"/"reg" = that point only, "any" = any logged-in point."""
    if path in PUBLIC:
        return None
    if path in ANY_POINT:
        return "any"
    if path in ER_PATHS or path.startswith(ER_PREFIXES):
        return "er"
    if path in REG_PATHS:
        return "reg"
    return "any"


def safe_next(raw: str) -> str:
    # Printable ASCII only: a browser drops tabs and line breaks ("/<tab>/x" becomes "//x"), and they would also split the header.
    ok = raw.startswith("/") and not raw.startswith("//") and "\\" not in raw and raw.isascii() and raw.isprintable()
    return raw if ok else ""


class LinkAuth:
    def __init__(self, env: dict, now=time.time):
        self.now = now
        self.codes = {p: (env.get(f"LINK_CODE_{p.upper()}") or "").strip() for p in POINT_NAMES}
        self.enabled = any(self.codes.values())
        self.bridge_token = env.get("BRIDGE_TOKEN") or ""
        seed = "|".join(["nyflow-link-session", self.bridge_token, *self.codes.values()])
        self.key = hashlib.sha256(seed.encode("utf-8")).digest()
        self.nets, self.bad_nets = [], []
        for item in (env.get("LINK_ALLOWED_IPS") or "").replace(" ", "").split(","):
            if not item:
                continue
            try:
                self.nets.append(ipaddress.ip_network(item, strict=False))
            except ValueError:
                self.bad_nets.append(item)
        self.gateway_key = (env.get("LINK_GATEWAY_KEY") or "").strip()
        self.https_flag = (env.get("LINK_REQUIRE_HTTPS") or "").strip().lower()
        self.require_https = self.https_flag == "true"
        self.fails: dict[str, list[float]] = {}
        self.lock = threading.Lock()

    def problems(self, real_hiwin: bool, demo: bool, sample: bool = False) -> list[str]:
        """Settings that must be fixed before the server may start."""
        out = [f"LINK_ALLOWED_IPS มีค่าที่อ่านไม่ได้: {x}" for x in self.bad_nets]
        set_codes = [c for c in self.codes.values() if c]
        if any(len(c) < 6 for c in set_codes):
            out.append("LINK_CODE_ER / LINK_CODE_REG ต้องยาวอย่างน้อย 6 ตัว")
        if len(set_codes) == 2 and set_codes[0] == set_codes[1]:
            out.append("LINK_CODE_ER กับ LINK_CODE_REG ต้องไม่ซ้ำกัน")
        if self.https_flag not in ("", "true", "false"):
            out.append("LINK_REQUIRE_HTTPS ต้องเป็น true หรือ false")
        if self.require_https and len(self.gateway_key) < 32:
            out.append("LINK_REQUIRE_HTTPS=true ต้องมี LINK_GATEWAY_KEY (รัน python3 setup.py)")
        if not demo and not all(self.codes.values()):
            out.append("ตั้งรหัสประจำจุด LINK_CODE_ER และ LINK_CODE_REG (ไม่ถามรหัสได้เฉพาะโหมดสาธิต)")
        if real_hiwin:
            if not sample and not self.require_https:
                out.append("เปิดใช้ HTTPS แล้วตั้ง LINK_REQUIRE_HTTPS=true (ดู README หัวข้อ HTTPS)")
            if demo:
                out.append("ปิด LINK_DEMO_MODE=false ก่อนต่อฐาน HiWin จริง (กันบัตรสาธิตปนข้อมูลจริง)")
            if self.bridge_token in WEAK_TOKENS:
                out.append("ตั้ง BRIDGE_TOKEN เป็นค่าสุ่ม (รัน python3 setup.py)")
            if not self.nets:
                out.append("ตั้ง LINK_ALLOWED_IPS เป็น IP ของเครื่องที่ ER และห้องบัตร")
        return out

    def client(self, peer: str, headers) -> tuple[str, bool]:
        """(workstation address, came over HTTPS). Headers count only when the gateway key matches."""
        given = headers.get("X-NYFlow-Gateway") or ""
        if self.gateway_key and hmac.compare_digest(given.encode("utf-8"), self.gateway_key.encode("utf-8")):
            return (headers.get("X-Real-IP") or "").strip() or peer, True
        return peer, False

    def ip_allowed(self, ip: str) -> bool:
        if not self.nets:
            return True
        try:
            addr = ipaddress.ip_address(ip.removeprefix("::ffff:"))
        except ValueError:
            return False
        return any(addr in n for n in self.nets)

    def _sign(self, point: str, exp: int) -> str:
        return hmac.new(self.key, f"{point}.{exp}".encode(), hashlib.sha256).hexdigest()[:40]

    def cookie_header(self, point: str, secure: bool = False) -> str:
        exp = int(self.now()) + TTL_S
        return f"{COOKIE}={point}.{exp}.{self._sign(point, exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age={TTL_S}{'; Secure' if secure else ''}"

    @staticmethod
    def clear_cookie_header() -> str:
        return f"{COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"

    def point_from_cookie(self, header: str | None) -> str | None:
        for part in (header or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name != COOKIE:
                continue
            point, _, rest = value.partition(".")
            exp_s, _, sig = rest.partition(".")
            if point not in POINT_NAMES or not exp_s.isdigit() or int(exp_s) < self.now():
                return None
            return point if hmac.compare_digest(sig, self._sign(point, int(exp_s))) else None
        return None

    def try_login(self, ip: str, code: str) -> str:
        """Returns a point name, "bad", or "locked"."""
        now = self.now()
        with self.lock:
            recent = [t for t in self.fails.get(ip, []) if now - t < FAIL_WINDOW_S]
            if len(recent) >= MAX_FAILS:
                self.fails[ip] = recent
                return "locked"
            for point, expected in self.codes.items():
                if expected and hmac.compare_digest(code.strip().encode("utf-8"), expected.encode("utf-8")):
                    self.fails.pop(ip, None)
                    return point
            self.fails[ip] = recent + [now]
            return "bad"


def parse_login_form(raw: bytes) -> tuple[str, str]:
    qs = parse_qs(raw.decode("utf-8", "replace"))
    return (qs.get("code") or [""])[0], safe_next((qs.get("next") or [""])[0])


def login_page(next_path: str = "", message: str = "") -> bytes:
    msg = f'<p class="err">{html.escape(message)}</p>' if message else ""
    return f"""<!doctype html><html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>NYFlow Link — เข้าใช้งาน</title>
<style>body{{font-family:system-ui,'Sarabun',sans-serif;background:#f4f6f8;display:grid;place-items:center;min-height:100vh;margin:0}}
form{{background:#fff;padding:28px 32px;border-radius:12px;box-shadow:0 2px 12px #0002;width:min(360px,90vw)}}
h1{{font-size:1.25rem;margin:0 0 6px}}p{{color:#555;margin:0 0 16px}}.err{{color:#b00020;font-weight:600}}
input{{width:100%;box-sizing:border-box;font-size:1.5rem;padding:10px;letter-spacing:.2em;text-align:center;border:1px solid #bbb;border-radius:8px}}
button{{margin-top:14px;width:100%;font-size:1.1rem;padding:10px;border:0;border-radius:8px;background:#0b6e4f;color:#fff}}</style></head>
<body><form method="post" action="/login"><h1>NYFlow Link</h1><p>ใส่รหัสประจำจุด (ER หรือห้องบัตร)</p>{msg}
<input name="code" type="password" inputmode="numeric" autocomplete="off" autofocus required>
<input type="hidden" name="next" value="{html.escape(next_path)}"><button type="submit">เข้าใช้งาน</button></form></body></html>""".encode("utf-8")


AUTH_JS = b"""// NYFlow Link: when the point login expires, go back to the code page instead of failing quietly.
(function () {
  const orig = window.fetch.bind(window);
  window.fetch = async function (...args) {
    const res = await orig(...args);
    if (res.status === 401 && res.headers.get('X-Login-Required') === '1') {
      location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    }
    return res;
  };
})();
"""
