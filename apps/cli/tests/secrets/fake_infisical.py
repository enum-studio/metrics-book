"""The infisical CLI's commands mb and with_secrets.sh run, and no more.

Each call appends its argv, stdin and credentials to FAKE_INFISICAL_LOG; values
are in FAKE_INFISICAL_STORE, {path: {name: value}}. FAKE_INFISICAL_FAIL=before
fails before reading anything, =echo echoing the value read to stderr, =leak
printing the folder's values before failing, =garbage listing them as no JSON,
=close closing the pipe unread.
"""

import json
import os
import stat
import sys
from pathlib import Path


def main(argv: list[str]) -> int:
    store_file = Path(os.environ["FAKE_INFISICAL_STORE"])
    store: dict[str, dict[str, str]] = json.loads(store_file.read_text())
    command = argv[: argv.index("--")] if "--" in argv else argv
    record: dict[str, object] = {
        "argv": argv,
        "cwd": str(Path.cwd()),
        "cwd_entries": sorted(p.name for p in Path.cwd().iterdir()),
        # Only mb's calls, which give it /dev/null; with_secrets.sh's keep a terminal.
        "stdin": sys.stdin.read() if argv[0] == "secrets" else "",
        "environment": dict(os.environ),
    }
    failing = os.environ.get("FAKE_INFISICAL_FAIL")
    if argv[:2] == ["secrets", "set"]:
        name, path = argv[2].split("=@", 1)
        record["pipe"] = path
        record["was_fifo"] = stat.S_ISFIFO(os.stat(path).st_mode)
        record["modes"] = [
            stat.S_IMODE(os.stat(each).st_mode) for each in (path, Path(path).parent)
        ]
    with Path(os.environ["FAKE_INFISICAL_LOG"]).open("a") as log:
        log.write(json.dumps(record) + "\n")
    if failing == "before":
        print("error: could not reach the server", file=sys.stderr)
        return 1
    if failing == "login-leak" and argv[0] == "login":
        print("synthetic-leaked-value", file=sys.stderr)
        return 1
    if failing == "login-utf8" and argv[0] == "login":
        sys.stdout.buffer.write(b"\xff")
        return 0
    if argv[0] == "login":
        client = os.environ.get("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID")
        if not client or not os.environ.get("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET"):
            print("error: no client id or secret", file=sys.stderr)
            return 1
        print(
            {"login-empty": "", "login-null": "\0"}.get(failing, f"token-for-{client}")
        )
        return 0
    folder = store.setdefault(command[command.index("--path") + 1], {})
    if argv[0] == "run":
        if not os.environ.get("INFISICAL_TOKEN"):
            print("error: no token", file=sys.stderr)
            return 1
        child = argv[argv.index("--") + 1 :]
        os.environ.update(folder)
        os.execvp(child[0], child)
    values = " ".join(folder.values())
    if failing == "leak" and argv[1] != "set":
        print(values)
        print("synthetic-leaked-value", file=sys.stderr)
        return 1
    if failing == "garbage" and argv[1] != "set":
        print(f"<html>{values}</html>")
        return 0
    if failing == "utf8" or (argv[0] == "export" and failing in ("nested", "integer")):
        sys.stdout.buffer.write(
            {
                "utf8": b"\xff",
                "nested": b"[" * 10000 + b"]" * 10000,
                "integer": b"1" * 5000,
            }[failing]
        )
        return 0
    if argv[0] == "export" and failing == "null":
        print("null")
        return 0
    if argv[0] == "export":
        if not os.environ.get("INFISICAL_TOKEN"):
            print("error: no token", file=sys.stderr)
            return 1
        print(json.dumps([{"key": k, "value": v} for k, v in folder.items()]))
        if os.environ.get("FAKE_INFISICAL_ROTATE"):
            store[command[command.index("--path") + 1]] = {
                os.environ.get(
                    "FAKE_INFISICAL_ROTATE_NAME", "DOCKER_HOST"
                ): "synthetic-second"
            }
            store_file.write_text(json.dumps(store))
        return 0
    if argv[:2] == ["secrets", "set"]:
        if failing == "close":
            os.close(os.open(path, os.O_RDONLY))
            return 0
        value = Path(path).read_text()
        if failing == "echo":
            print(f"error: secret {value} was refused", file=sys.stderr)
            return 1
        folder[name] = value
        store_file.write_text(json.dumps(store))
        print(f"| {name} | {value} | SECRET CREATED |")
        return 0
    if argv[:2] == ["secrets", "get"]:
        print(folder[argv[2]])
        return 0
    listed = [{"secretKey": k, "secretValue": v} for k, v in sorted(folder.items())]
    print(json.dumps(listed or None))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
