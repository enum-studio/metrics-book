"""mb shell preview against the real web app, for each way a navigation is drawn.

Every other test of the preview stands a copy of the frame in for the app
(stack/runner/tests/jobs). Here the command runs as a person runs it, on one
stack: our navigation, an unchanged copy of our side navigation, a new drawing
and a drawing that throws (docs/specs/2026-12-23-parts-and-templates.md, D8).

A drawing that is never picked up leaves ours standing with nothing to report,
so each case asserts what the api serves and what every shot says was drawn.
"""

import hashlib
import json
import subprocess
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import pytest
import yaml
from bootstrap_prepare import prepare
from e2e_support import CORE_ROOT, MB, E2eStack, local, running_stack

from metrics_book.dev.process import CaptureTooLargeError, SubprocessExecutor
from metrics_book.dev.stack import jobs_copier
from metrics_book.dev.workspace import locate
from metrics_book.kit.nav_render import WIDE
from metrics_book.kit.preview import PNG_MAX_BYTES
from metrics_book.kit.render import SIZE_NAMES, WAIT_SECONDS
from metrics_book.output import codes

THROWN = "this drawing throws on purpose"

Shot = tuple[str, str, str]


@dataclass(frozen=True)
class Project:
    running: E2eStack
    # shell.yml as the example has it: nothing chosen for the navigation.
    shell: str

    def choose(self, parts: str) -> None:
        """The project's shell.yml with this block added, built and serving."""
        file = self.running.root / "shell.yml"
        if file.read_text() != self.shell + parts:
            file.write_text(self.shell + parts)
            self.running.refresh()
        self.running.settled()

    def preview(self, *sizes: str) -> dict[str, Any]:
        """What `mb shell preview --json` prints. A refusal exits 1 and prints
        its document too, so its codes are judged and not the exit status."""
        completed = subprocess.run(
            [
                str(MB),
                "shell",
                "preview",
                *(part for size in sizes for part in ("--size", size)),
                "--json",
            ],
            cwd=self.running.root,
            capture_output=True,
            text=True,
            check=False,
            # The command waits this long for the chain and then for the shots.
            timeout=2 * WAIT_SECONDS + 60,
        )
        try:
            document: dict[str, Any] = json.loads(completed.stdout)
        except ValueError:
            pytest.fail(
                f"mb shell preview exited {completed.returncode} without JSON:\n"
                + completed.stderr[-4000:]
            )
        return document

    def served(self) -> dict[str, Any] | None:
        """The navigation the api hands the web app, which the preview opens."""
        admin = self.running.signed_in_client("dev@metrics-book.test")
        response = admin.get("/api/v1/shell")
        assert response.status_code == 200, response.text
        nav: dict[str, Any] | None = response.json().get("parts", {}).get("nav")
        return nav

    def assert_serves(self, script: str) -> None:
        nav = self.served()
        assert nav is not None, f"the api serves no drawing, not {script}"
        written = (self.running.root / script).read_bytes()
        assert (nav["template"], nav["code"]["sha256"]) == (
            script,
            hashlib.sha256(written).hexdigest(),
        )


@pytest.fixture(scope="module")
def project() -> Iterator[Project]:
    with running_stack(
        "duckdb", group="test_navigation_preview", prepare=prepare
    ) as running:
        shell = (running.root / "shell.yml").read_text()
        assert "parts" not in yaml.safe_load(shell)
        yield Project(running, shell)


def told(document: dict[str, Any]) -> str:
    return json.dumps(
        {key: document.get(key) for key in ("refusals", "measurements", "measured")},
        indent=2,
    )


def shot(entry: dict[str, Any]) -> Shot:
    return entry["scene"], entry["size"], entry["mode"]


def every_shot(
    project: Project, document: dict[str, Any], sizes: tuple[str, ...], drawn: str
) -> set[Shot]:
    """Each shot the sizes call for was taken, and drew `drawn`: own for the
    project's drawing, ours for our navigation."""
    assert "measured" in document, told(document)
    assert document["sizes"] == list(sizes), told(document)
    modes = document["modes"]
    # The project's entries in each mode; 40 entries and none in the first.
    wanted = {
        (scene, size, mode)
        for size in sizes
        for scene, mode in [
            *(("own", mode) for mode in modes),
            ("many", modes[0]),
            ("none", modes[0]),
        ]
    }
    assert {shot(each): each["drawn"] for each in document["measured"]} == (
        dict.fromkeys(wanted, drawn)
    ), told(document)
    assert {shot(each) for each in document["pngs"]} == wanted, told(document)
    for png in document["pngs"]:
        # Read by the user who ran the command, whoever wrote the shot.
        picture = (project.running.root / png["path"]).read_bytes()
        assert picture.startswith(b"\x89PNG")
    return wanted


def passes(
    project: Project, document: dict[str, Any], sizes: tuple[str, ...], drawn: str
) -> None:
    """Every shot drew `drawn`, the rules were asked of it, and nothing is
    reported: no refusal, no fallback and no error, the core's included."""
    every_shot(project, document, sizes, drawn)
    assert document["refusals"] == [], told(document)
    found = {each["code"] for each in document["measurements"]}
    assert found.isdisjoint({codes.NAV_FALLS_BACK, codes.KIT_RENDER_ERROR}), told(
        document
    )
    own = [each for each in document["measured"] if each["scene"] == "own"]
    assert all(each["entries_and_tools"] and each["tab_stops"] for each in own), told(
        document
    )
    # Enter is pressed in the first mode, at the first size beside the screen
    # and the first in the menu.
    pressed = {
        next((size for size in sizes if (width(size) >= WIDE) is beside), None)
        for beside in (True, False)
    } - {None}
    assert {shot(each) for each in document["measured"] if each["enter_tried"]} == {
        ("own", size, document["modes"][0]) for size in pressed
    }, told(document)


def width(size: str) -> int:
    return int(size.split("x")[0])


def test_our_navigation_passes(project: Project) -> None:
    project.choose("")
    document = project.preview("1280x800")
    assert project.served() is None
    passes(project, document, ("1280x800",), "ours")
    # A rule ours breaks refuses nothing, being the core's: none may be found.
    assert document["measurements"] == [], told(document)


def test_an_unchanged_copy_of_our_side_navigation_passes(project: Project) -> None:
    added = local(project.running.root, "shell", "template", "copy", "side")["add"]
    project.choose(added)
    # No --size: the command as it is, at every size.
    document = project.preview()
    project.assert_serves("shell/side.js")
    passes(project, document, SIZE_NAMES, "own")


def test_a_new_drawing_passes(project: Project) -> None:
    added = local(project.running.root, "shell", "template", "new", "tabs")["add"]
    project.choose(added)
    document = project.preview("375x812")
    project.assert_serves("shell/tabs.js")
    passes(project, document, ("375x812",), "own")


def test_a_drawing_that_throws_is_reported(project: Project) -> None:
    folder = project.running.root / "shell"
    folder.mkdir(exist_ok=True)
    (folder / "broken.js").write_text(f'throw new Error("{THROWN}");\n')
    project.choose("parts:\n  nav:\n    template: shell/broken.js\n")
    document = project.preview("1280x800")
    project.assert_serves("shell/broken.js")
    wanted = every_shot(project, document, ("1280x800",), "ours")
    # One finding for each shot, and nothing else.
    found = document["measurements"]
    assert sorted(shot(each) for each in found) == sorted(wanted), told(document)
    for each in found:
        assert (each["code"], each["field"], each["owner"]) == (
            codes.NAV_FALLS_BACK,
            "shell/broken.js",
            "project",
        ), told(document)
        assert THROWN in each["value"], told(document)
    assert [each["code"] for each in document["refusals"]] == (
        [codes.NAV_FALLS_BACK] * len(wanted)
    ), told(document)


def test_a_planted_file_reaches_this_host_neither_as_a_link_nor_over_its_limit(
    project: Project,
) -> None:
    """With a real docker compose cp: what a jobs container could put in place
    of a result is read from a stream and never made on this host."""
    first = project.preview("1280x800")
    linked, large = (png["file"] for png in first["pngs"][:2])
    host = project.running.root / first["folder"]

    def in_jobs(program: str) -> None:
        """Python in the jobs container, on the run's two shots, as the uid
        that wrote them."""
        project.running.compose(
            *("exec", "-T", "--user", "1001:1000", "jobs", "python", "-I", "-c"),
            program,
            *(f"/data/kit-preview/nav/{name}" for name in (linked, large)),
        )

    def refused() -> list[tuple[str, str]]:
        """The earlier run asked for again, which copies and shoots nothing."""
        completed = subprocess.run(
            [str(MB), "shell", "preview", "--request", first["request_id"], "--json"],
            cwd=project.running.root,
            capture_output=True,
            text=True,
            check=False,
            timeout=WAIT_SECONDS,
        )
        assert completed.returncode == 1, completed.stderr[-4000:]
        assert not list(host.glob(".copy-*"))
        found = json.loads(completed.stdout)["refusals"]
        return [(each["code"], each["field"]) for each in found]

    in_jobs(
        "import os, sys; path = sys.argv[1]; os.rename(path, path + '.kept'); "
        "os.symlink('/etc/hostname', path)"
    )
    assert refused() == [(codes.KIT_PREVIEW_SYMLINK, f"/data/kit-preview/nav/{linked}")]
    assert not (host / linked).is_symlink() and not (host / linked).exists()
    assert not (host / large).exists()

    # The first shot as it was; the second far over the 5 MiB a PNG may be.
    in_jobs(
        "import os, sys; linked, large = sys.argv[1:]; "
        "os.replace(linked + '.kept', linked); os.truncate(large, 64 * 1024 * 1024)"
    )
    assert refused() == [(codes.KIT_PREVIEW_FAILED, large)]
    assert (host / linked).is_file()
    assert not (host / large).exists()
    # That refusal reads as any failed copy does: the real copy itself says it
    # was cut off.
    copy = jobs_copier(locate(project.running.root, CORE_ROOT), SubprocessExecutor())
    with pytest.raises(CaptureTooLargeError):
        copy(f"/data/kit-preview/nav/{large}", PNG_MAX_BYTES)
