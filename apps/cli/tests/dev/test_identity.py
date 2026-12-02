import re
from pathlib import Path

import pytest
import testkit

from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.project import load_project


def test_workers_separate_stacks_and_ports_but_share_core_images(
    tmp_path: Path, repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev.images import core_images
    from metrics_book.dev.workspace import locate

    project = load_project(testkit.project(tmp_path / "project", "identity"))
    workspace = locate(project.root, core=repo_root)
    monkeypatch.delenv("MB_DEV_PORT", raising=False)
    monkeypatch.setenv("MB_DEV_NAMESPACE", "gw0")
    first = derive_dev_identity(Path("/work/checkout"))
    core = core_images(workspace)
    monkeypatch.setenv("MB_DEV_NAMESPACE", "gw1")
    second = derive_dev_identity(Path("/work/checkout"))
    assert first.project_name.endswith("-gw0")
    assert second.project_name.endswith("-gw1")
    assert first.port != second.port
    assert core_images(workspace) == core


def test_a_path_keeps_its_identity_and_another_path_has_another() -> None:
    first = derive_dev_identity(Path("/a/b"))

    assert derive_dev_identity(Path("/a/b")) == first
    assert derive_dev_identity(Path("/a/c")) != first


def test_the_name_is_mb_and_eight_hex_digits_and_the_port_is_in_range() -> None:
    for index in range(200):
        name, port = derive_dev_identity(Path(f"/work/checkout_{index}"))

        assert re.fullmatch(r"mb_[0-9a-f]{8}", name)
        assert 30000 <= port <= 39999


def test_a_path_reached_through_a_symlink_is_the_same_checkout(
    tmp_path: Path,
) -> None:
    (tmp_path / "real").mkdir()
    (tmp_path / "link").symlink_to(tmp_path / "real")

    assert derive_dev_identity(tmp_path / "link") == derive_dev_identity(
        tmp_path / "real"
    )


def test_a_chosen_port_replaces_the_port_and_keeps_the_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    derived = derive_dev_identity(Path("/a/b"))

    monkeypatch.setenv("MB_DEV_PORT", "3100")

    assert derive_dev_identity(Path("/a/b")) == (derived.project_name, 3100)


@pytest.mark.parametrize("value", ["app", "80", "65536", "3100.5", "-3100"])
def test_a_chosen_port_that_cannot_be_one_is_refused(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("MB_DEV_PORT", value)

    with pytest.raises(DevError, match="MB_DEV_PORT"):
        derive_dev_identity(Path("/a/b"))
