"""Time how long `mb check` takes over a project's action tests.

It writes a project with --actions actions in a temporary folder: the example in
examples/ecommerce/demo/refund_order, once for each, with a policy, a person file and
nine tests of its own. Every second one is run by a handler. Then it runs the check
`outbound_tests` over all of them, as `mb check --all` does after a change to a shared
policy, and prints one JSON line a round: the seconds, the cases put to the api's
decision and the load of the machine before it. A finding ends it with exit 1, so a
time is never one of a check that proved nothing.

    uv run python stack/dev/action_timing.py --actions 50 --rounds 3

The target is 30 seconds for 50 actions
(docs/specs/2026-12-23-proving-what-was-built.md). It builds this checkout's api image
first where it is not there, outside the time, and needs the pinned Cerbos image. On
Linux the handlers run here; elsewhere they need the jobs image, which it builds too.
Run it alone: other load moves the numbers. The time leaves out Python's own start.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from unittest import mock

import yaml

from metrics_book.action_scenarios import scenarios
from metrics_book.checks import outbound_tests
from metrics_book.checks.changes import all_files
from metrics_book.checks.test_images import ensure_image
from metrics_book.dev.images import ProofImage
from metrics_book.init.compose import project_compose
from metrics_book.project import action_policies

ROOT = Path(__file__).parents[2]
PROJECT = Path("examples/ecommerce")
EXAMPLE = ROOT / PROJECT / "demo/refund_order"
NAME = "refund_order"
POLICIES = "access/policies/actions"
TESTS = "tests/actions"
HANDLER = """\
def run(action, call):
    sent = call("shop.refund_order", path={"entity_key": action.entity_key})
    if not sent.ok:
        return action.fail("The shop did not refund it.")
    return action.done()
"""


def write_project(root: Path, count: int) -> list[str]:
    """The example project with the refund `count` times, each with its own files."""
    for file in all_files(ROOT, within=(PROJECT,)):
        target = root / file.relative_to(PROJECT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / file, target)
    shutil.copytree(EXAMPLE, root, dirs_exist_ok=True)
    stack = yaml.safe_load((root / "stack.yml").read_text())
    (root / "compose.yml").write_text(
        project_compose(stack["name"], connection_actions_enabled=True)
    )
    action = yaml.safe_load((root / f"actions/{NAME}.yml").read_text())
    policy = (root / f"{POLICIES}/{NAME}.yaml").read_text()
    tests = (root / f"{TESTS}/{NAME}.yml").read_text()
    (root / "handlers").mkdir(exist_ok=True)
    names = [f"{NAME}_{number}" for number in range(count)]
    for number, name in enumerate(names):
        document = {**action, "policy": name}
        if number % 2:
            document |= {
                "does": "update",
                "uses": ["shop.refund_order"],
                "target": {"connection": "shop", "handler": name},
            }
            (root / f"handlers/{name}.py").write_text(HANDLER)
        (root / f"actions/{name}.yml").write_text(yaml.safe_dump(document))
        (root / f"{POLICIES}/{name}.yaml").write_text(
            policy.replace(f"version: {NAME}", f"version: {name}")
        )
        (root / f"{TESTS}/{name}.yml").write_text(tests)
    (root / f"actions/{NAME}.yml").unlink()
    (root / f"{POLICIES}/{NAME}.yaml").unlink()
    (root / f"{TESTS}/{NAME}.yml").unlink()
    return names


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--actions", type=int, default=50)
    parser.add_argument("--rounds", type=int, default=3)
    given = parser.parse_args(argv)
    kinds = ("api",) if sys.platform == "linux" else ("api", "jobs")
    images = {
        kind: ProofImage(ensure_image(ROOT, kind), own_build=True) for kind in kinds
    }
    with tempfile.TemporaryDirectory(prefix="mb-action-timing-") as folder:
        root = Path(folder).resolve() / "project"
        root.mkdir()
        names = write_project(root, given.actions)
        cases, _, _ = scenarios(root, names)
        for _ in range(given.rounds):
            load = os.getloadavg()[0]
            said = io.StringIO()
            # A check is a new process, so it has read no policy before.
            action_policies._parsed.cache_clear()
            began = time.monotonic()
            with (
                mock.patch.object(outbound_tests, "_images", lambda _: images),
                contextlib.redirect_stdout(said),
            ):
                code = outbound_tests.main(["--full", str(root / "stack.yml")])
            seconds = round(time.monotonic() - began, 1)
            if code != 0 or said.getvalue():
                print(said.getvalue(), file=sys.stderr)
                return 1
            print(
                json.dumps(
                    {
                        "actions": given.actions,
                        "cases": len(cases),
                        "seconds": seconds,
                        "load": round(load, 1),
                        "cpus": os.cpu_count(),
                        "api": images["api"].reference,
                    }
                ),
                flush=True,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
