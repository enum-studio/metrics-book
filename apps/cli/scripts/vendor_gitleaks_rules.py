"""Regenerate the history rules from checksum-verified upstream sources."""

import argparse
import hashlib
import tomllib
from urllib.request import urlopen

from metrics_book.checks.tools import GITLEAKS_HISTORY_RULES

COMMIT = "83d9cd684c87d95d656c1458ef04895a7f1cbd8e"
VERSION = "v8.30.1"
CONFIG_SHA = "e163e53b9e7e8a8511e77271e2b323ed057759542a6d988258afe3a1fa329caf"
LICENSE_SHA = "e3884b252b3bfc045e55be43a34d1e80da070bc6f804ac95bf4660e97d62ebc6"


def download(path: str, checksum: str) -> str:
    url = f"https://raw.githubusercontent.com/gitleaks/gitleaks/{COMMIT}/{path}"
    with urlopen(url, timeout=30) as response:
        content: bytes = response.read()
    if hashlib.sha256(content).hexdigest() != checksum:
        raise ValueError(f"Upstream checksum mismatch: {url}")
    return content.decode()


def regenerate() -> str:
    original = download("config/gitleaks.toml", CONFIG_SHA)
    start = original.index("paths = [", original.index("[allowlist]"))
    end = original.index("\n]\n", start) + 3
    filtered = original[:start] + original[end:]
    before, after = tomllib.loads(original), tomllib.loads(filtered)
    del before["allowlist"]["paths"]
    if before != after:
        raise ValueError("Regeneration must remove only [allowlist] paths")
    license_text = "\n".join(
        "# " + line if line else "#"
        for line in download("LICENSE", LICENSE_SHA).splitlines()
    )
    return (
        f"# Gitleaks {VERSION} rules with the global path allowlist "
        "removed for history.\n"
        f"# Source: https://github.com/gitleaks/gitleaks/blob/{COMMIT}/config/gitleaks.toml\n"
        f"# Upstream SHA-256: {CONFIG_SHA}\n#\n" + license_text + "\n\n" + filtered
    ).rstrip() + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    arguments = parser.parse_args()
    content = regenerate()
    if arguments.check:
        if GITLEAKS_HISTORY_RULES.read_text() != content:
            parser.exit(1, "Vendored Gitleaks rules differ; regenerate them\n")
    else:
        GITLEAKS_HISTORY_RULES.write_text(content)
