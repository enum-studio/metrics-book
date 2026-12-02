import fcntl
import importlib
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
from testkit import cache

semantic_module = importlib.import_module("testkit.semantic")


@pytest.fixture
def checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    monkeypatch.setattr(cache, "CHECKOUT", tmp_path)
    monkeypatch.delenv("MB_TEST_CACHE", raising=False)
    source = tmp_path / "templates/ecommerce/transform/orders.sql"
    source.parent.mkdir(parents=True)
    source.write_text("select 1")
    (source.parent / ".gitignore").write_text("target/\ndbt_packages/\nlogs/\n")
    subprocess.run(["git", "add", "."], cwd=tmp_path, check=True)
    return tmp_path


@pytest.mark.parametrize(
    "cache_folder", [None, ".metrics_book/state", ".metrics_book/state/custom"]
)
def test_semantic_builds_once_per_key_and_preserves_the_serving_build(
    checkout: Path, monkeypatch: pytest.MonkeyPatch, cache_folder: str | None
) -> None:
    if cache_folder is not None:
        monkeypatch.setenv("MB_TEST_CACHE", str(checkout / cache_folder))
    source = checkout / "templates/ecommerce/transform/orders.sql"
    builds: list[Path] = []

    def build(state: Path) -> None:
        with (
            (state.parent / "lock").open("a") as lock,
            pytest.raises(BlockingIOError),
        ):
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        (state / "serving").write_text(source.read_text())
        builds.append(state)

    monkeypatch.setattr(semantic_module, "_build", build)
    first = testkit.semantic()
    assert testkit.semantic() == first
    assert builds == [first]
    assert first.is_relative_to(cache.root() / "semantic")

    source.write_text("select 2")
    second = testkit.semantic()
    assert second != first
    assert testkit.semantic() == second
    assert builds == [first, second]
    assert (first / "serving").read_text() == "select 1"
    assert (second / "serving").read_text() == "select 2"

    source.write_text("select 1")
    assert testkit.semantic() == first
    assert builds == [first, second]


def test_semantic_key_tracks_names_bytes_and_untracked_inputs_but_not_dbt_output(
    checkout: Path,
) -> None:
    transform = checkout / "templates/ecommerce/transform"
    source = transform / "orders.sql"
    first = semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout)
    for folder in ("target", "dbt_packages", "logs"):
        output = transform / folder / "generated.sql"
        output.parent.mkdir()
        output.write_text("ignored output")
    assert (
        semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout) == first
    )

    source.write_text("select 2")
    assert (
        semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout) != first
    )
    source.write_text("select 1")
    source.rename(transform / "renamed.sql")
    assert (
        semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout) != first
    )
    (transform / "renamed.sql").rename(source)
    assert (
        semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout) == first
    )

    extra = transform / "new.sql"
    extra.write_text("select 3")
    assert (
        semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout) != first
    )
    extra.unlink()
    source.unlink()
    assert (
        semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout) != first
    )


def test_semantic_refuses_cache_outside_state_before_writing(
    checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    outside = checkout / "outside"
    state = checkout / ".metrics_book/state"
    state.mkdir(parents=True)
    escaped = state / "escaped"
    escaped.symlink_to(outside, target_is_directory=True)
    for root in (checkout, outside, escaped):
        monkeypatch.setenv("MB_TEST_CACHE", str(root))
        with pytest.raises(ValueError, match="state must be a folder under"):
            testkit.semantic()
    assert not outside.exists()
    assert list(state.iterdir()) == [escaped]


def test_semantic_refuses_linked_state_before_creating_a_lock(
    checkout: Path,
) -> None:
    redirected = checkout / "redirected"
    redirected.mkdir()
    state = checkout / ".metrics_book/state"
    state.parent.mkdir()
    state.symlink_to(redirected, target_is_directory=True)
    with pytest.raises(ValueError, match="state must be a folder under"):
        testkit.semantic()
    assert list(redirected.iterdir()) == []


def test_semantic_refuses_a_linked_entry_even_if_ready(checkout: Path) -> None:
    outside = checkout / "outside"
    outside.mkdir()
    folder = (
        cache.root()
        / "semantic"
        / semantic_module.visible_key(semantic_module.SEMANTIC_INPUTS, checkout)
    )
    folder.mkdir(parents=True)
    (folder / "entry").symlink_to(outside, target_is_directory=True)
    (folder / cache.READY).touch()
    with pytest.raises(ValueError, match="state must be a folder under"):
        testkit.semantic()
    assert list(outside.iterdir()) == []


def test_semantic_build_runs_the_checkout_script(
    checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = checkout / ".metrics_book/state/custom/entry"
    calls: list[tuple[list[str], dict[str, object]]] = []

    def run(argv: list[str], **kwargs: object) -> None:
        calls.append((argv, kwargs))

    monkeypatch.setattr(semantic_module.subprocess, "run", run)
    semantic_module._build(state)
    assert calls == [
        (
            [
                sys.executable,
                "templates/ecommerce/semantic/scripts/dev_anfra.py",
                "build",
                "--state",
                str(state),
            ],
            {"cwd": checkout, "check": True, "timeout": 600},
        )
    ]
