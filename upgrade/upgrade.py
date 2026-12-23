"""Run on the Linux Docker host with Python 3.10+. Does not edit the old installation."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess as sp
import sys
import time
from pathlib import Path

os.umask(0o077)
base = Path(__file__).resolve().parent
new = base / "suite"
state = base / "state.json"


def require(ok, msg):
    if not ok:
        raise RuntimeError(msg)


def run(d, *args, quiet=False):
    r = sp.run(
        args,
        check=False,
        cwd=d,
        stdin=sp.DEVNULL,
        stdout=sp.PIPE,
        stderr=sp.STDOUT,
        text=True,
        errors="replace",
    )
    if r.returncode:
        if quiet:
            with (base / "private.log").open("a") as f:
                f.write(r.stdout)
        raise RuntimeError(
            "Failed: "
            + " ".join(args[:4])
            + (" (see private.log locally)" if quiet else "")
        )
    return r.stdout.strip()


def dc(d, *args, **kw):
    return run(d, "docker", "compose", *args, **kw)


def dock(*args):
    return run(base, "docker", *args)


def digest(p):
    return hashlib.sha256(p.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def config(d):
    return json.loads(dc(d, "config", "--format", "json"))


def phase(s):
    data["phase"] = s
    tmp = state.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(state)
    print(s, flush=True)


def running(d):
    return set(dc(d, "ps", "--status", "running", "--services").splitlines())


def check_files():
    for line in (base / "SHA256SUMS").read_text().splitlines():
        sha, name = line.split("  ", 1)
        require(
            hashlib.sha256((base / name).read_bytes()).hexdigest() == sha,
            "Package changed: " + name,
        )


def inspect_old(old):
    require(
        not any(k in os.environ for k in ["DOCKER_HOST", "DOCKER_CONTEXT"]),
        "Use local Docker",
    )
    require(dock("context", "show") == "default", "Use default local Docker context")
    require(
        not any(new.glob("compose.override.*"))
        and not any(new.glob("docker-compose.override.*")),
        "Unexpected override",
    )
    require(
        old != new and (old / ".env").is_file() and not (old / ".env").is_symlink(),
        "Need original .env (not .env.example)",
    )
    for name, sha in json.loads((base / "source.json").read_text()).items():
        if name in [".env.example", "compose.yaml"] or name.endswith(".md"):
            continue
        require(
            (old / name).is_file() and digest(old / name) == sha,
            "Not original ZIP: " + name,
        )
    require(
        digest(old / "compose.yaml")
        in [
            (base / "it.sha").read_text().strip(),
            json.loads((base / "source.json").read_text())["compose.yaml"],
        ],
        "Unknown compose.yaml",
    )
    require(
        not any(
            (old / n).exists()
            for n in [
                "compose.override.yaml",
                "compose.override.yml",
                "docker-compose.override.yml",
                "docker-compose.override.yaml",
            ]
        ),
        "Review local overrides",
    )
    raw = (old / ".env").read_text()
    keys = re.findall(r"^([A-Za-z_0-9]+)=", raw, re.MULTILINE)
    require(
        len(keys) == len(set(keys)) and "@generate@" not in raw and "@pin@" not in raw,
        "Check duplicates or unresolved secrets",
    )
    require(
        not set(keys).intersection(os.environ)
        and not any(k.startswith("COMPOSE_") for k in os.environ),
        "Unset shell overrides first",
    )
    require(
        not any(
            k.startswith("COMPOSE_")
            and k not in ["COMPOSE_PROJECT_NAME", "COMPOSE_PROFILES"]
            for k in keys
        ),
        "Review Compose overrides",
    )
    require(
        not any(
            k.startswith(
                ("LINK_HIWIN_", "NOTIFY_RELAY_", "LINK_DEMO_MODE", "BACKUP_OFFSITE_")
            )
            for k in keys
        ),
        "Review extra integration settings",
    )
    c = config(old)
    project = c["name"]
    services = c["services"]
    require(
        re.fullmatch("[a-z0-9][a-z0-9_-]{0,48}", project)
        and "COMPOSE_PROJECT_NAME=" + project in raw.splitlines(),
        "Project mismatch",
    )
    require(
        set(services)
        in [
            {"server", "sample", "link-app", "link-db", "notify", "notify-db"},
            {"server", "link-app", "link-db", "notify", "notify-db"},
        ],
        "Unsupported profiles",
    )
    require(running(old) == set(services), "Old services not all running")
    env = services["server"]["environment"]
    require(len(env.get("VIEW_PASSWORD") or "") >= 12, "Check VIEW_PASSWORD length")
    print(
        "Source ZIP matches. DB target:",
        "sample" if env["DB_HOST"] == "sample" else "external (review required).",
        flush=True,
    )
    require(env.get("DB_HOST"), "Missing DB host")
    require((env["DB_HOST"] != "sample" or "sample" in services), "Missing sample")
    vols = {}
    for svc, spec in services.items():
        cid = dc(old, "ps", "-q", svc)
        info = json.loads(dock("inspect", cid))[0]
        require(
            Path(
                info["Config"]["Labels"]["com.docker.compose.project.working_dir"]
            ).resolve()
            == old,
            "Wrong project directory",
        )
        require(
            info["State"].get("Health", {}).get("Status", "healthy") == "healthy",
            "Unhealthy " + svc,
        )
        actual = dict(x.split("=", 1) for x in info["Config"]["Env"] if "=" in x)
        require(
            all(
                actual.get(k) == v
                for k, v in spec.get("environment", {}).items()
                if v is not None
            ),
            "Running environment differs: " + svc,
        )
        for m in info["Mounts"]:
            if m["Type"] == "volume":
                vol = m["Name"]
                require(
                    vol.startswith(project + "_")
                    and dock("volume", "inspect", "-f", "{{.Driver}}", vol) == "local",
                    "Unknown volume",
                )
                vols[vol[len(project) + 1 :]] = vol
    require(
        set(vols)
        == {"reports", "cards-data", "alerts-data"}
        | ({"sample-data"} if "sample" in services else set()),
        "Unexpected volumes",
    )
    target = project + "-u107"
    require(
        not dock("ps", "-aq", "--filter", "label=com.docker.compose.project=" + target),
        "Target exists",
    )
    require(
        not any(
            v.startswith(target + "_") for v in dock("volume", "ls", "-q").splitlines()
        ),
        "Target volumes exist",
    )
    require(
        not any(
            v.startswith(target + "-")
            for v in dock("image", "ls", "--format", "{{.Repository}}").splitlines()
        ),
        "Target images exist",
    )
    require(
        not (new / ".env").is_symlink() and not (new / ".env").exists(),
        "Destination already configured",
    )
    root = Path(dock("info", "--format", "{{.DockerRootDir}}"))
    if not os.access(root, os.X_OK):
        root = root.parent
    size = sum(
        int(
            dock(
                "run",
                "--rm",
                "--network=none",
                "--mount",
                "type=volume,src=" + v + ",dst=/src,readonly",
                "--entrypoint",
                "du",
                "postgres:16-alpine",
                "-sk",
                "/src",
            ).split()[0]
        )
        * 1024
        for v in vols.values()
    )
    require(
        shutil.disk_usage(root).free > 2 * size + 3 * 1024**3
        and shutil.disk_usage(base).free > size + 1024**3,
        "Insufficient free disk space",
    )
    print(
        "Checked services:",
        len(services),
        "volumes:",
        len(vols),
        "Notify will be localhost only.",
    )
    return raw, project, target, vols, c


def apply(old):
    raw, project, target, vols, c = inspect_old(old)
    require(
        not any(
            k.startswith(("NOTIFY_RELAY_", "LINK_HIWIN_HOST", "BACKUP_OFFSITE_"))
            for k in os.environ
        ),
        "Unset integration overrides",
    )
    data.update(old=str(old), project=project, target=target, env=digest(old / ".env"))
    phase("preparing")
    for p in new.glob("*.sh"):
        p.chmod(0o755)
    for folder in ["nyflow-link/db/init", "nyflow-notify/db/migrations"]:
        for p in (new / folder).rglob("*"):
            p.chmod(0o755 if p.is_dir() or p.suffix == ".sh" else 0o644)
        (new / folder).chmod(0o755)
    raw = raw.rstrip("\n") + "\n"
    (new / ".env").write_text(
        raw.replace(
            "COMPOSE_PROJECT_NAME=" + project + "\n",
            "COMPOSE_PROJECT_NAME=" + target + "\n",
        )
        + "\nLINK_DEMO_MODE=true\n"
    )
    y = new / "compose.yaml"
    y.write_text(
        y.read_text().replace("image: nyflow-suite-", "image: " + target + "-")
    )
    run(new, "python3", "setup.py")
    n = config(new)
    require(
        n["name"] == target and set(n["services"]) == set(c["services"]),
        "Profile mismatch",
    )
    require(
        not n["services"]["link-app"]["environment"].get("LINK_HIWIN_HOST")
        and not n["services"]["notify"]["environment"].get("SANDBOX_WEBHOOK_URL"),
        "Unexpected integration",
    )
    for svc, desc in c["services"].items():
        nxt = n["services"][svc]
        if "build" in nxt:
            require(nxt["image"].startswith(target + "-"), "Image collision")
        for k, v in desc.get("environment", {}).items():
            if k in nxt.get("environment", {}):
                require(v == nxt["environment"][k], "Setting changed: " + k)
        for p in desc.get("ports", []):
            require(
                any(
                    a["target"] == p["target"]
                    and a["published"] == p["published"]
                    and a["host_ip"]
                    == ("127.0.0.1" if svc == "notify" else p["host_ip"])
                    for a in nxt["ports"]
                ),
                "Port changed: " + svc,
            )
    require(
        all(n["volumes"][v]["name"] == target + "_" + v for v in vols),
        "Unexpected destination",
    )
    dc(new, "build", quiet=True)
    dc(new, "run", "--rm", "--no-deps", "-T", "link-app", "--check-config", quiet=True)
    dc(new, "create", "--no-build", quiet=True)
    require(
        digest(old / ".env") == data["env"] and config(old) == c, "Old settings changed"
    )
    require(not running(new), "Unexpected new services running")
    phase("cutover")
    dc(old, "stop", "link-app", "server", "notify", quiet=True)
    dc(old, "stop", quiet=True)
    require(not running(old), "Old still running")
    for v, src in vols.items():
        require(not dock("ps", "-q", "--filter", "volume=" + src), "Volume in use")
        dock(
            "run",
            "--rm",
            "--network=none",
            "--mount",
            "type=volume,src=" + src + ",dst=/src,readonly",
            "--mount",
            "type=volume,src=" + target + "_" + v + ",dst=/dst",
            "--entrypoint",
            "sh",
            "postgres:16-alpine",
            "-ec",
            'test -z "$(ls -A /dst)"; cp -a /src/. /dst/; chown --reference=/src /dst 2>/dev/null || chown "$(stat -c %u:%g /src)" /dst; chmod "$(stat -c %a /src)" /dst; diff -qr /src /dst',
        )
        print("Verified clone:", v, flush=True)
    dc(
        new,
        "up",
        "-d",
        "--no-build",
        "--wait",
        "--wait-timeout",
        "100",
        "link-db",
        "notify-db",
        quiet=True,
    )
    run(new, "./update.sh", "--skip-pull", quiet=True)
    backup = max((new / "backups").glob("pre-update-*"))
    require(
        all(
            (backup / f).is_file()
            for f in ["suite.env", "reports.tgz", "link-db.sql.gz", "notify-db.sql.gz"]
        ),
        "Incomplete backup",
    )
    import tarfile

    with tarfile.open(backup / "reports.tgz") as archive:
        require(
            not any(Path(m.name).name.startswith("scan-queue.json") for m in archive),
            "Queue in backup",
        )
    run(new, "./restore.sh", "--check", str(backup), quiet=True)
    for i in range(6):
        try:
            run(new, "./status.sh", quiet=True)
            break
        except RuntimeError:
            if i == 5:
                raise
            time.sleep(5)
    for svc, user, schema, expected in [
        ("link-db", "nyflow", "app", 11),
        ("notify-db", "notify", "notify", 2),
    ]:
        count = dc(
            new,
            "exec",
            "-T",
            svc,
            "psql",
            "-U",
            user,
            "-d",
            user,
            "-Atc",
            "select count(*) from " + schema + "._schema_migrations",
        )
        require(int(count) >= expected, "Incomplete migrations: " + svc)
    print(run(new, "./status.sh"))
    phase("ready")


def rollback():
    old = Path(data["old"])
    require(
        digest(old / ".env") == data["env"]
        and config(old)["name"] == data["project"]
        and config(new)["name"] == data["target"],
        "Settings changed; review manually",
    )
    dc(new, "stop", quiet=True)
    require(not running(new), "New still running")
    dc(old, "start", quiet=True)
    dc(
        old,
        "up",
        "-d",
        "--no-build",
        "--no-recreate",
        "--wait",
        "--wait-timeout",
        "150",
        quiet=True,
    )
    require(running(old) == set(config(old)["services"]), "Check old services")
    phase("rolled-back")


if __name__ == "__main__":
    lock = (base / ".lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def interrupted(*args):
        raise RuntimeError("Interrupted")

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    data = {}
    try:
        require(
            not any(k.startswith("COMPOSE_") for k in os.environ),
            "Unset Compose overrides",
        )
        if sys.argv[1:] == ["rollback", "CONFIRM"]:
            data = json.loads(state.read_text())
            require(data["phase"] in ("ready", "cutover"), "No cutover to roll back")
            rollback()
        else:
            require(not state.exists(), "Use a fresh directory, check previous state")
            check_files()
            if len(sys.argv) == 3 and sys.argv[1] == "check":
                inspect_old(Path(sys.argv[2]).resolve())
            elif (
                len(sys.argv) == 4
                and sys.argv[1] == "apply"
                and sys.argv[3] == "TEST-ONLY"
            ):
                try:
                    apply(Path(sys.argv[2]).resolve())
                except Exception:
                    if data.get("phase") == "cutover":
                        rollback()
                    raise
            else:
                raise RuntimeError(
                    "Use check PATH | apply PATH TEST-ONLY | rollback CONFIRM"
                )
    except Exception as e:  # noqa: BLE001 - redact diagnostics that may contain settings
        sys.exit("STOP: " + (str(e) if type(e) is RuntimeError else type(e).__name__))
