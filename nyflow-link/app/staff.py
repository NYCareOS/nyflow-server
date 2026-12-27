"""Per-person staff login for the ER pages, on top of the point code.

Each person has a staff code (digits) and a PIN only they know. A session lives in Postgres, so disabling an
account or resetting a PIN cuts the person off at once. The browser holds a random token; only its hash is stored.
Every ER write takes the actor from this session, never from the request body.

A login ends after LINK_STAFF_IDLE_MIN without use. With LINK_STAFF_SHIFT=true it stays until the end of the shift
instead, and managing accounts asks for the PIN again.

On the server (first supervisor, or when nobody can log in):
  docker compose exec link-app python staff.py add 1001 "ชื่อ สกุล" --supervisor
  docker compose exec link-app python staff.py reset 1001 | disable 1001 | enable 1001 | list
"""
import hashlib
import hmac
import os
import re
import secrets
import sys
import threading
import time

import psycopg

import db

COOKIE = "nys"
SESSION_HOURS = 12
# Shift mode: 08:00, 16:00 and 24:00 Bangkok time (the shifts of er_shift_summary). People log in up to an hour before
# their shift and finish the last records up to half an hour after it.
SHIFT_S, SHIFT_EARLY_S, SHIFT_GRACE_S, BANGKOK_S = 8 * 3600, 3600, 1800, 7 * 3600
MAX_FAILS, LOCK_MIN = 5, 5
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1}
# Writes that change patient or card records, or staff accounts.
STAFF_PREFIXES = ("/api/triage/", "/api/cards/", "/api/staff/admin/")
# Digits typed with the keyboard left in Thai, plus Thai numerals.
THAI_DIGITS = str.maketrans("ๅ/-ภถุึคตจ๑๒๓๔๕๖๗๘๙๐", "12345678901234567890")
_hash_slots = threading.Semaphore(2)


def digits(raw) -> str:
    return str(raw or "").strip().translate(THAI_DIGITS)


def hash_pin(pin: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    with _hash_slots:
        return salt.hex() + "$" + hashlib.scrypt(pin.encode(), salt=salt, dklen=32, **SCRYPT).hex()


def pin_matches(pin: str, stored: str) -> bool:
    return hmac.compare_digest(hash_pin(pin, bytes.fromhex(stored.split("$")[0])), stored)


NO_ACCOUNT_HASH = hash_pin(secrets.token_hex(8))


def pin_problem(pin: str, staff_code: str) -> str | None:
    if not re.fullmatch(r"[0-9]{6,12}", pin):
        return "PIN ต้องเป็นตัวเลข 6 ถึง 12 หลัก"
    steps = {(int(b) - int(a)) % 10 for a, b in zip(pin, pin[1:])}
    if len(steps) == 1 and steps <= {0, 1, 9} or pin == staff_code:
        return "PIN นี้เดาง่ายเกินไป เลือกเลขที่ไม่เรียงกันและไม่ซ้ำกันทั้งหมด"
    return None


def temp_pin(staff_code: str) -> str:
    while True:
        pin = f"{secrets.randbelow(10 ** 6):06d}"
        if not pin_problem(pin, staff_code):
            return pin


def token_from_cookie(header: str | None) -> str:
    for part in (header or "").split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE:
            return value
    return ""


def cookie_header(token: str, secure: bool = False) -> str:
    return f"{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={SESSION_HOURS * 3600 if token else 0}{'; Secure' if secure else ''}"


def shift_end(now: float) -> int:
    """When a login made at `now` ends in shift mode, as Unix time."""
    return (int(now + SHIFT_EARLY_S + BANGKOK_S) // SHIFT_S + 1) * SHIFT_S - BANGKOK_S + SHIFT_GRACE_S


def fail(outcome: str, message: str) -> dict:
    return {"ok": False, "outcome": outcome, "message": message}


class StaffAuth:
    def __init__(self, env: dict, database_url: str):
        self.url = database_url
        self.flag = (env.get("LINK_STAFF_LOGIN") or "").strip().lower()
        self.enabled = self.flag in ("true", "on", "1", "yes")
        self.shift_flag = (env.get("LINK_STAFF_SHIFT") or "").strip().lower()
        self.shift = self.shift_flag in ("true", "on", "1", "yes")
        self.idle_raw = (env.get("LINK_STAFF_IDLE_MIN") or "10").strip()
        self.idle_min = int(self.idle_raw) if self.idle_raw.isdigit() else 0

    def problems(self, real_hiwin: bool = False) -> list[str]:
        out = []
        if real_hiwin and not self.enabled:
            out.append("เปิดล็อกอินรายคน LINK_STAFF_LOGIN=true ก่อนต่อฐาน HiWin จริง (เพิ่มหัวหน้าเวรคนแรกตาม README)")
        if not self.enabled and self.flag not in ("", "false", "off", "0", "no"):
            out.append("LINK_STAFF_LOGIN ต้องเป็น true หรือ false")
        if not 2 <= self.idle_min <= 60:
            out.append("LINK_STAFF_IDLE_MIN ต้องเป็น 2 ถึง 60 นาที")
        if not self.shift and self.shift_flag not in ("", "false", "off", "0", "no"):
            out.append("LINK_STAFF_SHIFT ต้องเป็น true หรือ false")
        return out

    def required(self, method: str, path: str, point: str | None) -> bool:
        """The registration desk keeps its point code; every other write needs a person."""
        return self.enabled and method == "POST" and path.startswith(STAFF_PREFIXES) and point != "reg"

    def _db(self):
        return db.connect(self.url)

    @staticmethod
    def _audit(conn, event, staff_id=None, by=None, ws=None, ip=None, note=None):
        conn.execute("insert into app.staff_audit (event, staff_id, by_staff_id, workstation_id, ip, note) values (%s,%s,%s,%s,%s,%s)",
                     (event, staff_id, by, ws, ip, note))

    @staticmethod
    def _hash(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    @staticmethod
    def _revoke(conn, staff_id):
        conn.execute("update app.staff_session set revoked_at = clock_timestamp() where staff_id = %s and revoked_at is null", (staff_id,))

    def supervisors(self) -> int:
        with self._db() as conn:
            return conn.execute("select count(*) from app.staff_account where is_supervisor and active").fetchone()[0]

    def current(self, token: str, touch: bool, fresh: bool = False) -> dict | None:
        """The person behind this token, or None. touch=True also restarts the idle timer.
        fresh=True (account administration) wants a PIN typed recently, because a shift login has no idle limit."""
        if not token:
            return None
        # A shift login ends on a shift boundary. One left over from idle mode does not, and must not come back to life.
        limit = (f"extract(epoch from x.expires_at)::bigint %% {SHIFT_S} = {shift_end(0) % SHIFT_S} and (%s = 0 or x.created_at > clock_timestamp() - make_interval(mins => %s))"
                 if self.shift else "x.last_seen_at > clock_timestamp() - make_interval(mins => %s)")
        args = (int(fresh), self.idle_min) if self.shift else (self.idle_min,)
        live = f"""x.token_hash = %s and x.revoked_at is null and x.expires_at > clock_timestamp()
                  and {limit}
                  and s.staff_id = x.staff_id and s.active and u.id = s.staff_id"""
        cols = "s.staff_id::text, u.display_name, s.is_supervisor, extract(epoch from x.expires_at)::bigint"
        q = (f"update app.staff_session x set last_seen_at = clock_timestamp() from app.staff_account s, app.app_user u where {live} returning {cols}"
             if touch else f"select {cols} from app.staff_session x, app.staff_account s, app.app_user u where {live}")
        with self._db() as conn:
            row = conn.execute(q, (self._hash(token), *args)).fetchone()
        return self._person(*row) if row else None

    def _person(self, staff_id, name, supervisor, ends) -> dict:
        return {"id": str(staff_id), "name": name, "supervisor": supervisor, **({"until": ends} if self.shift else {})}

    def denied(self, event: str, staff: dict | None, ws, ip, path: str) -> None:
        with self._db() as conn:
            self._audit(conn, event, by=staff and staff["id"], ws=ws, ip=ip, note=path)

    def login(self, code, pin, new_pin, ws, ip, old_token: str = "") -> tuple[dict, str]:
        code, pin, new_pin = digits(code), digits(pin), digits(new_pin)
        wrong = fail("BAD_LOGIN", "รหัสเจ้าหน้าที่หรือ PIN ไม่ถูกต้อง")
        # Count the attempt before checking the PIN, so parallel guesses cannot get past the limit.
        with self._db() as conn:
            row = conn.execute(
                """update app.staff_account set
                          failed = case when locked_until is not null then 1 else failed + 1 end,
                          locked_until = case when locked_until is null and failed + 1 >= %s then clock_timestamp() + make_interval(mins => %s) end
                    where staff_code = %s and active and (locked_until is null or locked_until <= clock_timestamp())
                    returning staff_id, pin_hash, must_change""", (MAX_FAILS, LOCK_MIN, code)).fetchone()
            if not row:
                known = conn.execute("select staff_id, active from app.staff_account where staff_code = %s", (code,)).fetchone()
                locked = bool(known and known[1])
                # Never store the typed code: people sometimes type their PIN there.
                self._audit(conn, "login_locked" if locked else "login_disabled" if known else "login_unknown", known and known[0], ws=ws, ip=ip)
        if not row:
            pin_matches(pin, NO_ACCOUNT_HASH)
            return (fail("LOCKED", f"ใส่ PIN ผิด {MAX_FAILS} ครั้ง บัญชีนี้พัก {LOCK_MIN} นาที หรือให้หัวหน้าเวรรีเซ็ต PIN") if locked else wrong), ""
        staff_id, stored, must_change = row
        if not pin_matches(pin, stored):
            with self._db() as conn:
                self._audit(conn, "login_failed", staff_id, ws=ws, ip=ip)
            return wrong, ""
        reply = None
        if must_change and not new_pin:
            reply = fail("PIN_CHANGE_REQUIRED", "ใช้ PIN ชั่วคราวอยู่ ตั้ง PIN ของตัวเองก่อนเริ่มงาน")
        elif new_pin and (why := pin_problem(new_pin, code) or ("PIN ใหม่ต้องไม่ซ้ำ PIN เดิม" if new_pin == pin else None)):
            reply = fail("BAD_NEW_PIN", why)
        new_hash = hash_pin(new_pin) if new_pin and not reply else stored
        with self._db() as conn:
            # Same account, still active, PIN not reset meanwhile.
            ok = conn.execute(
                """update app.staff_account set failed = 0, locked_until = null, pin_hash = %s, must_change = must_change and %s, updated_at = clock_timestamp()
                    where staff_id = %s and active and pin_hash = %s returning (select display_name from app.app_user where id = staff_id), is_supervisor""",
                (new_hash, new_hash == stored, staff_id, stored)).fetchone()
            if not ok:
                return wrong, ""
            if reply:
                return reply, ""
            if new_hash != stored:
                self._revoke(conn, staff_id)
                self._audit(conn, "pin_changed", staff_id, staff_id, ws, ip)
            if old_token:
                conn.execute("update app.staff_session set revoked_at = clock_timestamp() where token_hash = %s and revoked_at is null", (self._hash(old_token),))
            conn.execute("delete from app.staff_session where expires_at < clock_timestamp() - interval '7 days'")
            token = secrets.token_urlsafe(32)
            ends = shift_end(time.time()) if self.shift else int(time.time()) + SESSION_HOURS * 3600
            conn.execute("insert into app.staff_session (token_hash, staff_id, workstation_id, ip, expires_at) values (%s,%s,%s,%s, to_timestamp(%s))",
                         (self._hash(token), staff_id, ws, ip, ends))
            self._audit(conn, "login", staff_id, staff_id, ws, ip)
        return {"ok": True, "staff": self._person(staff_id, *ok, ends)}, token

    def logout(self, token: str, ws=None, ip=None) -> None:
        if not token:
            return
        with self._db() as conn:
            row = conn.execute("update app.staff_session set revoked_at = clock_timestamp() where token_hash = %s and revoked_at is null returning staff_id",
                               (self._hash(token),)).fetchone()
            if row:
                self._audit(conn, "logout", row[0], row[0], ws, ip)

    # ---- account administration: by a supervisor on /staff, or by staff.py on the server (by=None) ----
    def add(self, code, name, supervisor: bool, by=None, ws=None, ip=None) -> dict:
        code, name = digits(code), " ".join(str(name or "").split())
        if not re.fullmatch(r"[0-9]{2,10}", code):
            return fail("BAD_REQUEST", "รหัสเจ้าหน้าที่ต้องเป็นตัวเลข 2 ถึง 10 หลัก")
        if not 2 <= len(name) <= 80:
            return fail("BAD_REQUEST", "ใส่ชื่อที่แสดงบนหน้าจอ 2 ถึง 80 ตัวอักษร")
        pin = temp_pin(code)
        try:
            with self._db() as conn:
                staff_id = conn.execute("insert into app.app_user (display_name, role) values (%s, %s) returning id",
                                        (name, "supervisor" if supervisor else "nurse")).fetchone()[0]
                conn.execute("insert into app.staff_account (staff_id, staff_code, is_supervisor, pin_hash) values (%s,%s,%s,%s)",
                             (staff_id, code, supervisor, hash_pin(pin)))
                self._audit(conn, "account_added", staff_id, by, ws, ip, "supervisor" if supervisor else None)
        except psycopg.errors.UniqueViolation:
            return fail("CODE_EXISTS", f"รหัสเจ้าหน้าที่ {code} มีอยู่แล้ว")
        return {"ok": True, "staff_code": code, "name": name, "temp_pin": pin}

    def reset(self, code, by=None, ws=None, ip=None) -> dict:
        code = digits(code)
        pin = temp_pin(code)
        with self._db() as conn:
            row = conn.execute("""update app.staff_account set pin_hash = %s, must_change = true, failed = 0, locked_until = null, updated_at = clock_timestamp()
                                   where staff_code = %s and staff_id is distinct from %s::uuid returning staff_id""", (hash_pin(pin), code, by)).fetchone()
            if not row:
                return fail("NOT_FOUND", "ไม่พบบัญชีนี้ หรือเป็นบัญชีของตัวเอง (ใช้ «เปลี่ยน PIN» แทน)")
            self._revoke(conn, row[0])
            self._audit(conn, "pin_reset", row[0], by, ws, ip)
        return {"ok": True, "staff_code": code, "temp_pin": pin}

    def set_active(self, code, active: bool, by=None, ws=None, ip=None) -> dict:
        code = digits(code)
        with self._db() as conn:
            row = conn.execute("""update app.staff_account set active = %s, failed = 0, locked_until = null, updated_at = clock_timestamp()
                                   where staff_code = %s and staff_id is distinct from %s::uuid returning staff_id""", (active, code, by)).fetchone()
            if not row:
                return fail("NOT_FOUND", "ไม่พบบัญชีนี้ หรือเป็นบัญชีของตัวเอง")
            if not active:
                self._revoke(conn, row[0])
            self._audit(conn, "enabled" if active else "disabled", row[0], by, ws, ip)
        return {"ok": True, "staff_code": code, "active": active}

    def listing(self) -> dict:
        with self._db() as conn:
            accounts = conn.execute(
                """select jsonb_build_object('staff_code', s.staff_code, 'name', u.display_name, 'supervisor', s.is_supervisor, 'active', s.active,
                          'must_change', s.must_change, 'locked', coalesce(s.locked_until > clock_timestamp(), false),
                          'last_login', (select max(a.at) from app.staff_audit a where a.staff_id = s.staff_id and a.event = 'login'))
                     from app.staff_account s join app.app_user u on u.id = s.staff_id order by s.active desc, s.staff_code""").fetchall()
            audit = conn.execute(
                """select jsonb_build_object('at', a.at, 'event', a.event, 'name', u.display_name, 'by', b.display_name, 'workstation_id', a.workstation_id, 'note', a.note)
                     from app.staff_audit a left join app.app_user u on u.id = a.staff_id left join app.app_user b on b.id = a.by_staff_id
                    order by a.id desc limit 50""").fetchall()
        return {"ok": True, "accounts": [r[0] for r in accounts], "audit": [r[0] for r in audit]}


def main(argv: list[str]) -> int:
    auth = StaffAuth(os.environ, os.environ.get("DATABASE_URL", ""))
    args = [a for a in argv if a != "--supervisor"]
    if args[:1] == ["add"] and len(args) == 3:
        res = auth.add(args[1], args[2], "--supervisor" in argv)
    elif args[:1] == ["reset"] and len(args) == 2:
        res = auth.reset(args[1])
    elif args[:1] in (["disable"], ["enable"]) and len(args) == 2:
        res = auth.set_active(args[1], args[0] == "enable")
    elif args == ["list"]:
        for a in auth.listing()["accounts"]:
            print(a["staff_code"], a["name"], "หัวหน้าเวร" if a["supervisor"] else "", "" if a["active"] else "(ปิดใช้งาน)", "(PIN ชั่วคราว)" if a["must_change"] else "")
        return 0
    else:
        print(__doc__)
        return 2
    if not res["ok"]:
        print(res["message"], file=sys.stderr)
        return 1
    print(f"เรียบร้อย: {res['staff_code']}")
    if "temp_pin" in res:
        print(f"PIN ชั่วคราว (แสดงครั้งเดียว บอกเจ้าตัวเท่านั้น): {res['temp_pin']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
