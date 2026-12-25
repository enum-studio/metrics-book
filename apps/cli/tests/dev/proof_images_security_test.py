"""Which images mb check may run a project's tests in: a release's digests, or a
checkout's own build."""

import json
from dataclasses import replace
from pathlib import Path

import pytest

from metrics_book import __version__
from metrics_book.dev import images
from metrics_book.dev.images import proof_images
from metrics_book.dev.workspace import Workspace, locate

DIGEST = "sha256:" + "a" * 64


def reference(name: str, version: str = __version__, digest: str = DIGEST) -> str:
    return f"ghcr.io/enum-studio/metrics-book-{name}:{version}@{digest}"


@pytest.fixture
def released(acme: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """The file a released wheel carries, for a project on the released core."""
    path = tmp_path / "core_images.json"
    monkeypatch.setattr(images, "RELEASED_IMAGES", path)
    return path


def workspace(acme: Path, core: Path | None = None) -> Workspace:
    return Workspace(locate(acme).project, core)


def test_a_release_names_both_by_digest(acme: Path, released: Path) -> None:
    written = {name: reference(name) for name in ("api", "jobs")}
    released.write_text(json.dumps(written))
    found = proof_images(workspace(acme))
    assert {name: each.reference for name, each in found.items()} == written
    assert found["api"].pull() == f"Run docker pull {written['api']}."
    assert not found["api"].own_build


@pytest.mark.parametrize(
    "api",
    [
        None,
        f"ghcr.io/enum-studio/metrics-book-api:{__version__}",
        reference("api", "0.0.1"),
        reference("jobs"),
        reference("api", digest="sha256:short"),
        reference("api").replace("ghcr.io", "example.com"),
        f"--privileged {reference('api')}",
        reference("api") + "\n",
        7,
    ],
)
def test_anything_but_the_release_own_digest_proves_nothing(
    acme: Path, released: Path, api: object
) -> None:
    released.write_text(json.dumps({"api": api, "jobs": reference("jobs")}))
    found = proof_images(workspace(acme))
    assert found["api"].reference is None
    assert "digest" in found["api"].why
    assert found["jobs"].reference == reference("jobs")


@pytest.mark.parametrize("text", [None, "", "[]", "not json"])
def test_a_wheel_without_the_file_proves_nothing(
    acme: Path, released: Path, text: str | None
) -> None:
    if text is not None:
        released.write_text(text)
    assert {each.reference for each in proof_images(workspace(acme)).values()} == {None}


def test_a_jobs_image_no_release_builds_proves_nothing(
    acme: Path, released: Path
) -> None:
    released.write_text(json.dumps({name: reference(name) for name in ("api", "jobs")}))
    project = locate(acme).project
    warehouse = replace(project.stack.warehouse, type="bigquery")
    project = replace(project, stack=replace(project.stack, warehouse=warehouse))
    found = proof_images(Workspace(project, None))
    assert found["jobs"].reference is None
    assert "bigquery" in found["jobs"].why
    assert found["api"].reference == reference("api")


def test_a_project_on_another_core_proves_nothing(acme: Path, released: Path) -> None:
    released.write_text(json.dumps({name: reference(name) for name in ("api", "jobs")}))
    project = locate(acme).project
    project = replace(project, stack=replace(project.stack, core="0.0.1"))
    found = proof_images(Workspace(project, None))
    assert {each.reference for each in found.values()} == {None}


def test_a_checkout_runs_its_own_build_and_says_so(acme: Path, repo_root: Path) -> None:
    found = proof_images(workspace(acme, repo_root))
    assert all(each.own_build and each.reference for each in found.values())
    assert "mb build" in found["api"].pull()
