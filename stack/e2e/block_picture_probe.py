"""Draw blocks of the sample shop as pictures, on the real stack and its renderer.

Run on a test VM, not on a laptop (stack/dev/README.md):

    uv run python stack/e2e/block_picture_probe.py --output DIR

It starts a copy of examples/ecommerce on DuckDB, runs its chain, signs in as the
development admin and exports blocks of management/overview as pictures through
the api, the way a reader's Download image does. Each picture is saved in DIR,
named block-width-theme.png, and checked: a PNG exactly twice as wide as the
width asked for. The export that checks the width is the api's own; a width the
api refuses, and a picture without a width or theme, are checked as well.
"""

import argparse
import io
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

# Run as a script, this file lacks pytest's pythonpath: the checkout and testkit.
_CHECKOUT = Path(__file__).resolve().parents[2]
sys.path[:0] = [
    str(_CHECKOUT),
    str(_CHECKOUT / "stack/testkit/src"),
    str(_CHECKOUT / "stack/e2e"),
]

from e2e_support import (  # noqa: E402
    CORE_ROOT,
    E2eStack,
    dev_up,
    make_project,
    owned_run,
    tear_down,
)
from PIL import Image  # noqa: E402

PAGE = "management/overview"
ADMIN = "dev@metrics-book.test"
# The overview's table of where sales grow and fall, and its first tiles.
PICTURES = (
    ("3.0", 900, "light"),
    ("3.0", 900, "dark"),
    ("3.0", 343, "light"),
    ("3.0", 343, "dark"),
    ("0.0", 343, "light"),
)


def export(stack: E2eStack, body: dict[str, object]) -> bytes:
    admin = stack.signed_in_client(ADMIN)
    reply = admin.post(f"/api/v1/pages/{PAGE}/export", json=body)
    deadline = time.monotonic() + 300
    while reply.status_code == 202:
        assert time.monotonic() < deadline, "The picture did not finish in time"
        time.sleep(1)
        reply = admin.get(f"/api/v1/page-exports/{reply.json()['export_id']}")
    assert reply.status_code == 200, reply.text
    assert reply.headers["content-type"] == "image/png"
    return reply.content


def draw(stack: E2eStack, output: Path) -> None:
    admin = stack.signed_in_client(ADMIN)
    for block, width, theme in PICTURES:
        image = export(
            stack, {"format": "png", "block": block, "width": width, "theme": theme}
        )
        with Image.open(io.BytesIO(image)) as picture:
            assert picture.format == "PNG"
            # The block's own width at twice the scale.
            assert picture.width == 2 * width, (block, width, picture.size)
            assert picture.height > 2 * 40, (block, width, picture.size)
        (output / f"block-{block}-{width}-{theme}.png").write_bytes(image)
        print(f"drew block {block} at {width} px in {theme}: {len(image)} bytes")
    # What the api refuses, as structured refusals, before any file is queued.
    for body, code in (
        ({"format": "png", "block": "3.0", "theme": "light"}, "width_needed"),
        (
            {"format": "png", "block": "3.0", "width": 159, "theme": "light"},
            "width_invalid",
        ),
        (
            {"format": "png", "block": "3.0", "width": 2001, "theme": "light"},
            "width_invalid",
        ),
        ({"format": "png", "block": "3.0", "width": 900}, "theme_needed"),
        ({"format": "pdf", "width": 900}, "width_unused"),
    ):
        refused = admin.post(f"/api/v1/pages/{PAGE}/export", json=body)
        assert refused.status_code == 400, (body, refused.text)
        assert refused.json()["error"] == f"pages.export_{code}", refused.text
    print("refused: a missing or out-of-range width, a missing theme")


def probe(output: Path) -> None:
    state = CORE_ROOT / ".metrics_book/state/block-picture"
    state.mkdir(parents=True, exist_ok=True)
    parent = Path(tempfile.mkdtemp(dir=state))
    root = make_project(parent, "duckdb")
    try:
        dev_up(root)
        stack = E2eStack(root, "duckdb", parent / "credentials")
        built = stack.run_job("chain")
        assert (built.status, built.error) == ("passed", None), built
        draw(stack, output)
    finally:
        tear_down(root)
        shutil.rmtree(parent)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    options = parser.parse_args()
    options.output.mkdir(parents=True, exist_ok=True)
    with owned_run():
        probe(options.output)
    print(json.dumps({"passed": True, "output": str(options.output)}))


if __name__ == "__main__":
    main()
