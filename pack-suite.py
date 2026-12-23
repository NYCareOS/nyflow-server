"""Build the distribution only from staged project files."""
import subprocess, sys, zipfile
from pathlib import Path
root = Path(__file__).resolve().parent
def git(*args):
    return subprocess.check_output(["git", *args], cwd=root)
tree = git("write-tree").decode().strip()
files = git("ls-tree", "-r", "-z", "--name-only", tree).decode().strip("\0").split("\0")
with zipfile.ZipFile(sys.argv[1], "x", zipfile.ZIP_DEFLATED) as out:
    for name in files:
        path = Path(name)
        if name not in ("README.md", ".env.example", "compose.yaml", "setup.py", "update.sh", "status.sh", "backup.sh", "restore.sh", "offsite.sh", "offline-images.sh") and path.parts[0] not in ("install", "nyflow-insight", "nyflow-notify", "nyflow-link", "https"):
            continue
        if path.name.startswith("docker-compose") or (path.name in (".env.example","README.md") and len(path.parts)==2):
            continue
        if path.name in (".env", "bridge.ini", "popup.ini") or path.suffix.lower() in (".pem",".key",".csv",".env",".zip",".log"):
            raise ValueError(name)
        if name.endswith("-IT.md"):
            name_out = "nyflow-insight/Insight-IT.md"
        else:
            name_out = name
        entry = zipfile.ZipInfo("NYFlow/"+name_out)
        entry.external_attr = (0o100755 if name in ("update.sh", "status.sh", "backup.sh", "restore.sh", "offsite.sh", "offline-images.sh", "nyflow-link/db/init/02_baseline.sh") else 0o100644) << 16
        out.writestr(entry,git("show",tree+":"+name),zipfile.ZIP_DEFLATED)
