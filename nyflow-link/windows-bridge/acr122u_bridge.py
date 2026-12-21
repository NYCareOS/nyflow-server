"""NYCare Registration Link V1 - Lightweight Windows ACR122U Bridge.
Zero external packages (uses Windows winscard.dll + Python stdlib).
Sends heartbeat and NFC card taps over LAN to the Docker Compose server.
"""
import argparse
import ctypes
from ctypes import wintypes
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

SCARD_SCOPE_SYSTEM = 2
SCARD_SHARE_SHARED = 2
SCARD_PROTOCOL_T0 = 1
SCARD_PROTOCOL_T1 = 2
SCARD_LEAVE_CARD = 0


class SCARD_IO_REQUEST(ctypes.Structure):
    _fields_ = [("dwProtocol", wintypes.DWORD), ("cbPciLength", wintypes.DWORD)]


def load_env_file(path: str) -> None:
    if not os.path.exists(path):
        return
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())


def list_readers() -> list[str]:
    if sys.platform != "win32":
        return []
    ws = ctypes.WinDLL("winscard.dll")
    hctx = ctypes.c_void_p()
    if ws.SCardEstablishContext(SCARD_SCOPE_SYSTEM, None, None, ctypes.byref(hctx)) != 0:
        return []
    try:
        buflen = wintypes.DWORD(0)
        if ws.SCardListReadersW(hctx, None, None, ctypes.byref(buflen)) != 0 or buflen.value == 0:
            return []
        buf = ctypes.create_unicode_buffer(buflen.value)
        if ws.SCardListReadersW(hctx, None, buf, ctypes.byref(buflen)) != 0:
            return []
        return [r for r in "".join(buf[:buflen.value]).split("\0") if r]
    finally:
        ws.SCardReleaseContext(hctx)


def select_reader(readers: list[str], match: str) -> str | None:
    """Pick only a reader whose name contains `match` (default: ACR122).
    Never falls back to readers[0], so a CDG Thai ID card reader on the same PC is untouched.
    """
    needle = (match or "").strip().lower()
    if not needle:
        return readers[0] if readers else None
    for r in readers:
        if needle in r.lower():
            return r
    return None


def read_uid_once(reader_name: str | None = None, reader_match: str = "ACR122") -> tuple[str | None, str | None]:
    if sys.platform != "win32":
        return None, None
    ws = ctypes.WinDLL("winscard.dll")
    hctx = ctypes.c_void_p()
    if ws.SCardEstablishContext(SCARD_SCOPE_SYSTEM, None, None, ctypes.byref(hctx)) != 0:
        return None, None
    try:
        if not reader_name:
            reader_name = select_reader(list_readers(), reader_match)
            if not reader_name:
                return None, None
        hcard = ctypes.c_void_p()
        proto = wintypes.DWORD(0)
        rc = ws.SCardConnectW(
            hctx,
            ctypes.c_wchar_p(reader_name),
            SCARD_SHARE_SHARED,
            SCARD_PROTOCOL_T0 | SCARD_PROTOCOL_T1,
            ctypes.byref(hcard),
            ctypes.byref(proto),
        )
        if rc != 0:
            return None, reader_name
        try:
            pio = SCARD_IO_REQUEST(proto.value, ctypes.sizeof(SCARD_IO_REQUEST))
            apdu = (ctypes.c_ubyte * 5)(0xFF, 0xCA, 0x00, 0x00, 0x00)
            recv = (ctypes.c_ubyte * 64)()
            rlen = wintypes.DWORD(64)
            rc = ws.SCardTransmit(hcard, ctypes.byref(pio), apdu, 5, None, recv, ctypes.byref(rlen))
            if rc != 0:
                return None, reader_name
            data = bytes(recv[:rlen.value])
            if len(data) >= 2 and data[-2:] == b"\x90\x00":
                return data[:-2].hex().upper(), reader_name
            return None, reader_name
        finally:
            ws.SCardDisconnect(hcard, SCARD_LEAVE_CARD)
    finally:
        ws.SCardReleaseContext(hctx)


def post_json(url: str, token: str, payload: dict) -> tuple[int, dict]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-Bridge-Token": token,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8"))
        except Exception:
            return e.code, {"ok": False, "error": str(e)}
    except Exception as e:
        return 0, {"ok": False, "error": str(e)}


def main() -> None:
    parser = argparse.ArgumentParser(description="NYCare Windows ACR122U Bridge")
    parser.add_argument("--once", action="store_true", help="Send one heartbeat (and card tap if present) then exit")
    args = parser.parse_args()

    base_dir = os.path.dirname(os.path.abspath(__file__))
    load_env_file(os.path.join(base_dir, "config.env"))

    server_url = os.environ.get("SERVER_URL", "http://127.0.0.1:8787").rstrip("/")
    workstation_id = os.environ.get("WORKSTATION_ID", "WS-REG-01")
    token = os.environ.get("BRIDGE_TOKEN", "dev-bridge-token-change-me")
    reader_match = os.environ.get("READER_MATCH", "ACR122")

    all_readers = list_readers()
    reader = select_reader(all_readers, reader_match)
    skipped = [r for r in all_readers if r != reader]
    print(
        f"[bridge] workstation={workstation_id} server={server_url} "
        f"match={reader_match!r} reader={reader} skipped={skipped}",
        flush=True,
    )

    code, res = post_json(
        f"{server_url}/api/bridge/heartbeat",
        token,
        {"workstation_id": workstation_id, "reader": reader},
    )
    print(f"[bridge] heartbeat status={code} ok={res.get('ok')}", flush=True)

    if args.once:
        uid, rname = read_uid_once(reader, reader_match)
        if uid:
            tcode, tres = post_json(
                f"{server_url}/api/tap",
                token,
                {"workstation_id": workstation_id, "card_uid": uid, "reader": rname},
            )
            print(f"[bridge] tap uid={uid} status={tcode} state={tres.get('state')}", flush=True)
        return

    stop = threading.Event()

    def heartbeat_loop():
        while not stop.is_set():
            rname = select_reader(list_readers(), reader_match)
            post_json(
                f"{server_url}/api/bridge/heartbeat",
                token,
                {"workstation_id": workstation_id, "reader": rname},
            )
            stop.wait(10)

    threading.Thread(target=heartbeat_loop, daemon=True).start()

    last_uid = None
    try:
        while True:
            uid, rname = read_uid_once(None, reader_match)
            if uid and uid != last_uid:
                last_uid = uid
                tcode, tres = post_json(
                    f"{server_url}/api/tap",
                    token,
                    {"workstation_id": workstation_id, "card_uid": uid, "reader": rname},
                )
                print(f"[bridge] tap uid={uid} status={tcode} resp={tres}", flush=True)
            elif not uid:
                last_uid = None
            time.sleep(0.25)
    except KeyboardInterrupt:
        stop.set()
        print("[bridge] stopped", flush=True)


if __name__ == "__main__":
    main()
