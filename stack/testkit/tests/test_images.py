"""Content keys and serialization against a fake Docker executable."""

import fcntl
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
import testkit
from testkit import cache

from metrics_book.checks.test_images import _locked, _prefix


@pytest.fixture
def engine(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(cache, "CHECKOUT", tmp_path)
    script = tmp_path / "docker"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, pathlib, sys\n"
        "root = pathlib.Path(__file__).parent\n"
        "args = sys.argv[1:]\n"
        "with (root / 'calls').open('a') as log: log.write(json.dumps(args)+'\\n')\n"
        "if '--format={{.Id}}' in args:\n"
        " print((root / 'base').read_text()); sys.exit()\n"
        "if args[:2] == ['image', 'inspect']:\n"
        " sys.exit(0 if (root / args[-1].replace(':', '_')).exists() else 1)\n"
        "sys.stdin.read()\n"
        "if (root / 'fail').exists(): sys.exit('step 3 failed: no such file')\n"
        "(root / args[args.index('--tag')+1].replace(':', '_')).touch()\n"
    )
    script.chmod(0o755)
    (tmp_path / "base").write_text("base-one")
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    return tmp_path


def builds(engine: Path) -> int:
    return sum(
        json.loads(line)[0] == "build"
        for line in (engine / "calls").read_text().splitlines()
    )


def test_one_build_across_calls_and_threads(engine: Path) -> None:
    assert callable(getattr(testkit, "image", None)), "shared image builder missing"
    with ThreadPoolExecutor(2) as pool:
        tags = list(pool.map(lambda _: testkit.image("FROM scratch"), range(2)))
    assert tags[0] == tags[1] == testkit.image("FROM scratch")
    assert tags[0].startswith(_prefix(engine, "project"))
    assert builds(engine) == 1


@pytest.mark.parametrize(
    "change", ["file", "mode", "link", "base", "arg", "named", "option", "recipe"]
)
def test_every_input_changes_tag(engine: Path, change: str) -> None:
    context = engine / "context"
    context.mkdir()
    file = context / "file"
    file.write_text("one")
    link = context / "link"
    link.symlink_to("file")
    named = engine / "named"
    named.mkdir()
    recipe, args, options = "FROM base", {"VALUE": "one"}, ()
    first = testkit.image(
        recipe,
        context=context,
        base="base",
        build_args=args,
        contexts={"extra": named},
        options=options,
    )
    if change == "file":
        file.write_text("two")
    if change == "mode":
        file.chmod(0o755)
    if change == "link":
        link.unlink()
        link.symlink_to("missing")
    if change == "base":
        (engine / "base").write_text("base-two")
    if change == "arg":
        args["VALUE"] = "two"
    if change == "named":
        (named / "new").write_text("two")
    if change == "option":
        options = ("--network=none",)
    if change == "recipe":
        recipe += "\nUSER 1"
    assert first != testkit.image(
        recipe,
        context=context,
        base="base",
        build_args=args,
        contexts={"extra": named},
        options=options,
    )
    assert builds(engine) == 2


def test_failed_build_retries(engine: Path) -> None:
    (engine / "fail").touch()
    with pytest.raises(subprocess.CalledProcessError) as failed:
        testkit.image("FROM scratch")
    assert "step 3 failed: no such file" in "".join(failed.value.__notes__)
    (engine / "fail").unlink()
    testkit.image("FROM scratch")
    assert builds(engine) == 2


def test_use_lease_is_shared_and_blocks_cleanup(engine: Path) -> None:
    testkit.image("FROM scratch")
    lease = engine / ".metrics_book/state/test-images/project-use.lock"
    with lease.open("a") as other_worker:
        fcntl.flock(other_worker, fcntl.LOCK_SH | fcntl.LOCK_NB)
    with pytest.raises(BlockingIOError), _locked(engine, "project-use", wait=False):
        pass
