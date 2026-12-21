"""Create .env once, then on later runs add new blank or secret settings from .env.example. No Docker operations.

Existing values are never changed. New secrets are generated here and never printed.
"""
from pathlib import Path
import os
import re
import secrets

root = Path(__file__).resolve().parent
KEY = re.compile(r"^([A-Z][A-Z0-9_]*)=")


def fill(line: str) -> str:
    line = line.replace("@generate@", secrets.token_hex(24))
    while "@pin@" in line:
        line = line.replace("@pin@", f"{secrets.randbelow(10**8):08d}", 1)
    return line


template = (root / ".env.example").read_text(encoding="utf8").splitlines(True)
env_path = root / ".env"
try:
    fd = os.open(env_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
except FileExistsError:
    have = {m.group(1) for line in env_path.read_text(encoding="utf8").splitlines() if (m := KEY.match(line))}
    # Only add settings that are blank or generated secrets, so an old install never gains a value
    # that changes what it runs (for example COMPOSE_PROFILES or DB_HOST).
    missing = [line for line in template
               if (m := KEY.match(line)) and m.group(1) not in have
               and (not line[m.end():].strip() or "@generate@" in line or "@pin@" in line)]
    if missing:
        with open(env_path, "a", encoding="utf8") as f:
            f.write("\n# เพิ่มโดย setup.py จาก .env.example รุ่นใหม่\n" + "".join(fill(l if l.endswith("\n") else l + "\n") for l in missing))
        print("Existing .env preserved; added new settings: " + ", ".join(KEY.match(l).group(1) for l in missing))
    else:
        print("Existing .env preserved")
else:
    with os.fdopen(fd, "w", encoding="utf8") as f:
        f.write("".join(fill(line) for line in template))
    print("Created .env for local demo")
