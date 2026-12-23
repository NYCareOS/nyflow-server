"""Run on the operator's computer. Requires OpenSSH and an approved SSH login."""

import argparse
import re
import subprocess


def port(s):
    n = int(s)
    if not 1 <= n <= 65535:
        raise argparse.ArgumentTypeError("Expected a TCP port from 1 to 65535")
    return n


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="user@server or SSH alias")
    parser.add_argument(
        "--remote", type=port, default=8095, help="NOTIFY_PORT on server"
    )
    parser.add_argument("--local", type=port, default=18095)
    args = parser.parse_args()
    if not re.fullmatch(
        r"[A-Za-z0-9_][A-Za-z0-9_.-]*(?:@[A-Za-z0-9][A-Za-z0-9_.-]*)?", args.host
    ):
        parser.error("Use user@hostname or an SSH alias")
    print(
        f"After SSH connects, open http://127.0.0.1:{args.local}/  (Ctrl+C to close)",
        flush=True,
    )
    forward = f"127.0.0.1:{args.local}:127.0.0.1:{args.remote}"
    return subprocess.call(
        [
            "ssh",
            "-N",
            "-T",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ServerAliveInterval=30",
            "-L",
            forward,
            args.host,
        ]
    )


if __name__ == "__main__":
    raise SystemExit(main())
