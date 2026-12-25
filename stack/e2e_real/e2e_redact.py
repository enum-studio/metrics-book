"""Keeps the key, the Google Cloud project and the account out of everything the
real-account tests print or write."""

import json
import os
import re
import signal
import subprocess
import sys
from collections.abc import Mapping, Sequence

from preflight import CREDENTIAL, SETTINGS

from metrics_book.secrets import redact
from metrics_book.secrets.redact import REDACTED

# What Google's document says that every key's does.
PUBLIC = frozenset(
    {
        "type",
        "auth_uri",
        "token_uri",
        "auth_provider_x509_cert_url",
        "universe_domain",
    }
)
SHORTEST_LINE = 4
# An account or a project this test was not told of, such as a project's number.
ACCOUNT = re.compile(r"[\w.%+-]+(?:@|%40)[\w-]+(?:\.[\w-]+)*\.gserviceaccount\.com")
PROJECT = re.compile(r"(\bprojects/)[^/\s\"'?]+")


def private_values(environ: Mapping[str, str]) -> tuple[str, ...]:
    """Each value that must not be shown, and each line of one that has several."""
    text = environ.get(CREDENTIAL, "")
    values = [text]
    try:
        document = json.loads(text)
    except ValueError:
        document = {}
    if isinstance(document, dict):
        values += [str(value) for name, value in document.items() if name not in PUBLIC]
    try:
        settings = json.loads(environ.get(SETTINGS, ""))
    except ValueError:
        settings = {}
    if isinstance(settings, dict) and "project" in settings:
        values.append(str(settings["project"]))
    lines = [
        line
        for value in values
        for line in value.replace("\\n", "\n").splitlines()
        # The first and last line of a key say nothing of it.
        if len(line) >= SHORTEST_LINE and not line.startswith("-----")
    ]
    return tuple(dict.fromkeys(each for each in (*values, *lines) if each))


def redacted(text: str, values: Sequence[str]) -> str:
    text = ACCOUNT.sub(REDACTED, redact(text, values))
    return PROJECT.sub(rf"\g<1>{REDACTED}", text)


def run_redacted(argv: Sequence[str], environ: Mapping[str, str]) -> int:
    """Runs a program and prints what it and its children print, line by line, without
    any private value. Its exit code."""
    values = private_values(environ)
    with subprocess.Popen(
        argv,
        env=dict(environ),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        # A person's Ctrl-C reaches this process alone, which then asks once for an end.
        start_new_session=True,
    ) as process:
        assert process.stdout is not None
        try:
            for line in process.stdout:
                print(redacted(line, values), end="", flush=True)
        except BaseException:
            # Its own cleanup deletes what it made in the cloud, so it gets to end.
            if process.poll() is None:
                process.send_signal(signal.SIGTERM)
                for line in process.stdout:
                    print(redacted(line, values), end="", flush=True)
            raise
        return process.wait()


def main() -> int:
    return run_redacted(sys.argv[1:], os.environ)


if __name__ == "__main__":
    raise SystemExit(main())
