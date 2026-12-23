"""A navigation script runs for everyone who opens the app: mb check takes only a
regular file of the project with no call, storage or import in it, and mb never
writes over a file or through a link."""

import json
from pathlib import Path

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def problems(root: Path) -> list[Problem]:
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    return [p for p in found if p.severity == "error" and p.code.startswith("shell.")]


def choose(root: Path, template: str) -> None:
    path = root / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["parts"] = {"nav": {"template": template}}
    path.write_text(yaml.safe_dump(shell, sort_keys=False))


@pytest.mark.parametrize(
    ("line", "word"),
    [
        ('fetch("/api/v1/me");', "fetch"),
        ('window["fetch"]("x");', "fetch"),
        ("new XMLHttpRequest();", "XMLHttpRequest"),
        ('new WebSocket("wss://example.com");', "WebSocket"),
        ('new EventSource("x");', "EventSource"),
        ('navigator.sendBeacon("x");', "sendBeacon"),
        ("new RTCPeerConnection();", "RTCPeerConnection"),
        ("new webkitRTCPeerConnection();", "RTCPeerConnection"),
        ('localStorage.setItem("a", "b");', "localStorage"),
        ('sessionStorage.setItem("a", "b");', "sessionStorage"),
        ('indexedDB.open("a");', "indexedDB"),
        ("const seen = document.cookie;", "document.cookie"),
        ('const seen = document["cookie"];', "document.cookie"),
        ('import("https://example.com/a.js");', "import"),
        ('const a = "https://example.com"; fetch(a);', "fetch"),
        ("/* a note */ fetch(1);", "fetch"),
    ],
)
def test_a_call_storage_or_import_is_refused_and_never_built(
    page_project: Path, line: str, word: str
) -> None:
    (page_project / "shell").mkdir()
    (page_project / "shell/tabs.js").write_text(f"{line}\n")
    choose(page_project, "shell/tabs.js")

    found = [p for p in problems(page_project) if p.code == "shell.template_unsafe"]

    assert [p.value for p in found] == [word]
    with pytest.raises(RefusalError):
        page_catalog_json(page_project)


@pytest.mark.parametrize("linked", ["file", "folder"])
def test_a_linked_script_is_refused_and_its_target_never_built(
    page_project: Path, tmp_path_factory: pytest.TempPathFactory, linked: str
) -> None:
    outside = tmp_path_factory.mktemp("outside")
    (outside / "tabs.js").write_text("const private_canary = 1;\n")
    if linked == "file":
        (page_project / "shell").mkdir()
        (page_project / "shell/tabs.js").symlink_to(outside / "tabs.js")
    else:
        (page_project / "shell").symlink_to(outside)
    choose(page_project, "shell/tabs.js")

    assert "shell.template_missing" in {p.code for p in problems(page_project)}
    with pytest.raises(RefusalError) as caught:
        page_catalog_json(page_project)
    assert "private_canary" not in str(caught.value.refusals)


@pytest.mark.parametrize("command", [("new", "tabs"), ("copy", "side")])
def test_a_template_command_never_writes_over_a_file_or_through_a_link(
    page_project: Path,
    tmp_path_factory: pytest.TempPathFactory,
    command: tuple[str, str],
) -> None:
    kind, name = command
    outside = tmp_path_factory.mktemp("outside")
    target = outside / "kept.js"
    target.write_text("kept\n")
    folder = page_project / "shell"
    folder.mkdir()
    (folder / f"{name}.js").symlink_to(target)

    def run() -> tuple[int, str]:
        result = CliRunner().invoke(app, ["shell", "template", kind, name, "--json"])
        return result.exit_code, json.loads(result.stdout)["refusals"][0]["code"]

    assert run() == (1, "shell.template_exists")
    (folder / f"{name}.js").unlink()
    (folder / f"{name}.js").write_text("mine\n")
    assert run() == (1, "shell.template_exists")
    assert (folder / f"{name}.js").read_text() == "mine\n"
    assert target.read_text() == "kept\n"

    (folder / f"{name}.js").unlink()
    folder.rmdir()
    folder.symlink_to(outside)
    assert run()[0] == 1
    assert sorted(path.name for path in outside.iterdir()) == ["kept.js"]
