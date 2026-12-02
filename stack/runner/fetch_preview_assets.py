"""Fetch the image's public assets, refusing bytes other than the lock's."""

import base64
import hashlib
import json
import sys
from pathlib import Path
from urllib.request import urlopen


def fetch(lock: Path, destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    for asset in json.loads(lock.read_text()):
        with urlopen(asset["url"], timeout=60) as response:
            data = response.read()
        if (
            hashlib.sha256(data).hexdigest() != asset["sha256"]
            or base64.b64encode(hashlib.sha384(data).digest()).decode()
            != asset["sha384"]
        ):
            raise ValueError(f"Preview asset checksum mismatch: {asset['url']}")
        (destination / asset["file"]).write_bytes(data)


if __name__ == "__main__":
    fetch(Path(sys.argv[1]), Path(sys.argv[2]))
