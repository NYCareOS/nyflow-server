"""End-to-end tests for NYFlow Link read-only HiWin ovst lookup (Zero-PII)."""
import json
import os
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("LINK_TEST_URL", "http://127.0.0.1:18787").rstrip("/")
TOKEN = os.environ.get("BRIDGE_TOKEN", "test-bridge-token")


def req(method: str, path: str, payload: dict | None = None, headers: dict | None = None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    r = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def assert_eq(actual, expected, label):
    if actual != expected:
        raise AssertionError(f"FAIL {label}: expected {expected!r}, got {actual!r}")
    print(f"PASS {label}")


def main():
    # 1. Health reports hiwin_mode=ovst_readonly
    st, h = req("GET", "/api/health")
    assert_eq(st, 200, "GET /api/health returns 200")
    assert_eq(h.get("hiwin_mode"), "ovst_readonly", "/api/health reports ovst_readonly")

    # 2. Lookup ER visit from sample MariaDB ovst (hn=45 -> cln='20100' -> ฉุกเฉิน ER)
    st, r = req("POST", "/api/lookup", {"hn": "000045"})
    assert_eq(st, 200, "POST /api/lookup HN 000045 returns 200")
    assert_eq(r.get("ok"), True, "lookup ok=True")
    assert_eq(r.get("source"), "hiwin_ovst", "source is hiwin_ovst")
    assert_eq(r.get("zero_pii"), True, "zero_pii is True")
    assert_eq(r.get("count"), 1, "found 1 visit today for HN 000045")
    v = r["visits"][0]
    assert_eq(v["vn"], "45", "VN matches ovst.vn=45")
    assert_eq(v["service_point"], "ฉุกเฉิน ER", "cln 20100 mapped to ฉุกเฉิน ER")
    assert_eq(v["visit_type"], "ER", "visit_type is ER")
    assert_eq(v["birthdate"], None, "Zero-PII birthdate is None")

    # 3. Lookup OPD visit from sample MariaDB ovst (hn=12 -> cln='10100' -> OPD ทั่วไป)
    st, r2 = req("POST", "/api/lookup", {"hn": "12"})
    assert_eq(st, 200, "POST /api/lookup HN 12 returns 200")
    assert_eq(r2.get("count"), 1, "found 1 visit today for HN 12")
    assert_eq(r2["visits"][0]["service_point"], "OPD ทั่วไป", "cln 10100 mapped to OPD ทั่วไป")
    assert_eq(r2["visits"][0]["visit_type"], "OPD", "visit_type is OPD")

    # 4. Lookup non-existent HN returns ok=True, count=0
    st, r3 = req("POST", "/api/lookup", {"hn": "999999"})
    assert_eq(st, 200, "POST /api/lookup missing HN returns 200")
    assert_eq(r3.get("ok"), True, "missing HN ok=True")
    assert_eq(r3.get("count"), 0, "missing HN returns 0 visits")

    # 5. Full ER triage -> bind HiWin VN -> re-lookup flow on a fresh card
    uid = "AA99BB88"
    st, reg = req("POST", "/api/cards/register", {"uid": uid, "prefix": "N-"})
    assert_eq(st, 200, "register fresh card AA99BB88")
    assert_eq(reg.get("ok"), True, "register ok=True")

    st, tri = req("POST", "/api/triage/record", {
        "workstation_id": "WS-ER-HIWIN",
        "card_uid": uid,
        "esi": 2,
        "expected_encounter_id": None,
        "expected_acuity": None,
        "confirmed": False,
        "idempotency_key": "hiwin-test-triage-1",
    })
    assert_eq(st, 200, "record ESI 2")
    assert_eq(tri.get("ok"), True, "triage ok=True")

    st, bound = req("POST", "/api/triage/bind", {
        "workstation_id": "WS-ER-HIWIN",
        "card_uid": uid,
        "hn": "000045",
        "vn": "45",
        "identity_verified": True,
        "allow_pending_vn": False,
        "idempotency_key": "hiwin-test-bind-1",
    })
    assert_eq(st, 200, "bind HiWin VN 45 to ER encounter")
    assert_eq(bound.get("ok"), True, "triage/bind ok=True")

    # Re-lookup HN 000045 now marks VN 45 as already_bound=True
    st, r4 = req("POST", "/api/lookup", {"hn": "000045"})
    assert_eq(r4["visits"][0]["already_bound"], True, "VN 45 marked already_bound=True")

    print("\nALL HIWIN ZERO-PII OVST LOOKUP TESTS PASSED")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(exc, file=sys.stderr)
        sys.exit(1)
