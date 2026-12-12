"""Fetch the image's public assets, refusing bytes other than the lock's."""

import base64
import hashlib
import json
import sys
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

ATTEMPTS = 4
JSDELIVR = "https://cdn.jsdelivr.net/"
# jsDelivr serves the same files from these hosts. The lock's checksums decide
# whether the bytes are right, so a mirror cannot change what is installed.
JSDELIVR_MIRRORS = ("https://fastly.jsdelivr.net/", "https://gcore.jsdelivr.net/")


def sources(url: str) -> list[str]:
    if url.startswith(JSDELIVR):
        path = url[len(JSDELIVR) :]
        return [url, *(mirror + path for mirror in JSDELIVR_MIRRORS)]
    return [url]


def download(url: str) -> bytes:
    """Read one locked URL, from a mirror or after a wait if the route fails.

    A build runner can lose its route to one CDN host. Each round tries the
    URL and its mirrors, then waits twice as long before the next round. An
    HTTP error is a server's answer and is not retried.
    """
    for attempt in range(1, ATTEMPTS + 1):
        for source in sources(url):
            try:
                with urlopen(source, timeout=60) as response:
                    return response.read()
            except HTTPError:
                raise
            except OSError as error:
                print(f"{source}: {error}", file=sys.stderr)
        if attempt < ATTEMPTS:
            time.sleep(2**attempt)
    raise OSError(f"Preview asset unreachable: {url}")


def fetch(lock: Path, destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    for asset in json.loads(lock.read_text()):
        data = download(asset["url"])
        if (
            hashlib.sha256(data).hexdigest() != asset["sha256"]
            or base64.b64encode(hashlib.sha384(data).digest()).decode()
            != asset["sha384"]
        ):
            raise ValueError(f"Preview asset checksum mismatch: {asset['url']}")
        (destination / asset["file"]).write_bytes(data)


if __name__ == "__main__":
    fetch(Path(sys.argv[1]), Path(sys.argv[2]))
