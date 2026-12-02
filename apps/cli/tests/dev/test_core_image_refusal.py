import json
from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest
from dev_support import Call, FakeExecutor
from typer.testing import CliRunner

from metrics_book import __version__
from metrics_book.cli import app
from metrics_book.dev import DevError
from metrics_book.dev.images import REGISTRY


class ImageExecutor(FakeExecutor):
    local = remote = False
    docker_error = "denied: image unavailable " * 20

    def capture(
        self, argv: Sequence[str], cwd: Path, env: Mapping[str, str] | None = None
    ) -> str:
        if argv[0] != "docker" or "inspect" not in argv:
            return super().capture(argv, cwd, env)
        self.calls.append(Call("capture", tuple(argv), cwd, dict(env or {})))
        if (argv[1] == "image" and self.local) or (argv[1] == "buildx" and self.remote):
            return "{}"
        raise DevError(f"{' '.join(argv)} failed: {self.docker_error}")


@pytest.fixture
def image_executor(acme: Path, monkeypatch: pytest.MonkeyPatch) -> ImageExecutor:
    fake = ImageExecutor()
    monkeypatch.chdir(acme)
    monkeypatch.setattr("metrics_book.commands.build.executor", fake)
    monkeypatch.setattr("metrics_book.commands.dev.executor", fake)
    return fake


@pytest.mark.parametrize("command", [["build"], ["dev", "up"]])
def test_unavailable_core_refuses_before_building(
    image_executor: ImageExecutor, command: list[str]
) -> None:
    result = CliRunner().invoke(app, [*command, "--json"])
    assert result.exit_code == 1, result.output
    document = json.loads(result.stdout)
    assert document["refusals"] == [
        {
            "code": "build.core_image_unavailable",
            "field": "image",
            "value": f"{REGISTRY}/metrics-book-api:{__version__}",
            "rule": "the core image cannot be pulled or found locally",
            "suggestion": "Run this from a core checkout with --core <path>",
        }
    ]
    assert document["details"]["docker"] == image_executor.docker_error[:200]
    assert image_executor.calls[-2].argv[1:3] == ("image", "inspect")
    assert image_executor.calls[-1].argv[1:3] == ("buildx", "imagetools")
    assert image_executor.runs() == []


def test_version_mismatch_refuses_before_any_process(
    acme: Path, image_executor: ImageExecutor
) -> None:
    path = acme / "stack.yml"
    path.write_text(path.read_text().replace(f"core: {__version__}", "core: 99.0.0"))
    result = CliRunner().invoke(app, ["build", "--json"])
    assert result.exit_code == 1, result.output
    assert json.loads(result.stdout)["refusals"] == [
        {
            "code": "build.core_version_mismatch",
            "field": "core",
            "value": "99.0.0",
            "rule": f"this mb builds core {__version__}; the project pins 99.0.0",
            "suggestion": (
                f"Install the mb the project pins, or run mb upgrade {__version__}"
            ),
        }
    ]
    assert image_executor.calls == []


@pytest.mark.parametrize("local", [True, False])
def test_available_images_allow_building_in_api_jobs_order(
    image_executor: ImageExecutor, local: bool
) -> None:
    image_executor.local, image_executor.remote = local, not local
    result = CliRunner().invoke(app, ["build", "--json"])
    assert result.exit_code == 0, result.output
    lookups = [call.argv for call in image_executor.calls if "inspect" in call.argv]
    expected = []
    for service in ("api", "jobs"):
        image = f"{REGISTRY}/metrics-book-{service}:{__version__}"
        expected.append(("docker", "image", "inspect", image))
        if not local:
            expected.append(("docker", "buildx", "imagetools", "inspect", image))
    assert lookups == expected
    assert len(image_executor.runs()) == 4


def test_explicit_core_builds_without_a_lookup(
    core: Path, image_executor: ImageExecutor
) -> None:
    result = CliRunner().invoke(app, ["build", "--core", str(core), "--json"])
    assert result.exit_code == 0, result.output
    assert not any("inspect" in call.argv for call in image_executor.calls)
    assert len(image_executor.runs()) == 6
