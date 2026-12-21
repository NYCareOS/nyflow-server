"""Generate new installation credentials once. No Docker operations."""
from pathlib import Path
import secrets, os
root = Path(__file__).resolve().parent
template = (root / ".env.example").read_text(encoding="utf8")
data = "".join(line.replace("@generate@", secrets.token_hex(24)) for line in template.splitlines(True))
try:
    fd = os.open(root / ".env", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
except FileExistsError:
    print("Existing .env preserved")
else:
    with os.fdopen(fd, "w", encoding="utf8") as f:
        f.write(data)
    print("Created .env for local demo")
