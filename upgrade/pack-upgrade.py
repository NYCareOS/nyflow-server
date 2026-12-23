"""Build an immutable test kit from a reviewed Git commit, never from local settings."""

import hashlib
import subprocess
import sys
import zipfile
from pathlib import Path

repo = Path(__file__).resolve().parents[1]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=repo)


commit = git("rev-parse", "--verify", "HEAD^{commit}").decode().strip()
out = Path(f"NYFlow-014195e-to-{commit[:7]}.zip")
items = {"SOURCE.txt": f"NYCareOS/nyflow-server {commit}\n".encode()}
for path in git("ls-tree", "-rz", "--name-only", commit).decode().split("\0"):
    if not path:
        continue
    if path.startswith("upgrade/"):
        if Path(path).name not in {
            "upgrade.py",
            "source.json",
            "it.sha",
            "IT-START-TH.md",
            "VM-RESULTS-TH.md",
        }:
            continue
        name = Path(path).name
    else:
        name = "suite/" + path
    if Path(path).name in {
        ".env",
        "config.h",
        "bridge.ini",
        "popup.ini",
    } or path.endswith((".log", ".zip", ".key", ".pem", ".csv", ".env", ".crt")):
        sys.exit(f"Unexpected file: {path}")
    items[name] = git("show", f"{commit}:{path}")
assert {
    "upgrade.py",
    "it.sha",
    "source.json",
    "IT-START-TH.md",
    "VM-RESULTS-TH.md",
    "suite/notify-tunnel.py",
} <= items.keys()
items["SHA256SUMS"] = "".join(
    f"{hashlib.sha256(data).hexdigest()}  {name}\n"
    for name, data in sorted(items.items())
).encode()
with zipfile.ZipFile(out, "x") as z:
    for name, data in sorted(items.items()):
        entry = zipfile.ZipInfo("Upgrade/" + name)
        entry.external_attr = (0o100755 if name.endswith(".sh") else 0o100644) << 16
        z.writestr(entry, data, zipfile.ZIP_DEFLATED)
print(hashlib.sha256(out.read_bytes()).hexdigest(), out)
