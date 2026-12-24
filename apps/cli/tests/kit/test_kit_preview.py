"""mb kit preview: the command around the kit_preview job, without Docker.

The job and its measuring script have their own tests beside them in
stack/runner/tests/jobs; here the dev stack is a stand-in for run_job.
"""

import io
import json
import os
import tarfile
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands.kit import Size
from metrics_book.dev import DevError
from metrics_book.dev.process import CaptureTimeoutError, CaptureTooLargeError
from metrics_book.kit import render
from metrics_book.layouts import resolve_layout
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.palettes import colour


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "acme"
    testkit.example(root)
    monkeypatch.chdir(root)
    return root


def page_of(root: Path) -> str:
    from metrics_book.page_catalog import page_catalog_json

    return str(json.loads(page_catalog_json(root))["pages"][0]["path"])


def stand_in(
    root: Path,
    calls: list[tuple[str, Mapping[str, object] | None]],
    found: list[Any],
    *,
    run_id: str = "run-2",
    counts: Mapping[str, int] | None = None,
    timeouts: list[int] | None = None,
    specimen: bool = False,
) -> Any:
    # The jobs container's volume (conftest.jobs_volume).
    volume = root.parent / "jobs-volume"

    def run_job(
        workspace: object,
        executor: object,
        pipeline: str,
        *,
        wait: bool,
        dry_run: bool,
        timeout: int,
        arguments: Mapping[str, object] | None = None,
        request_id: str | None = None,
    ) -> dict[str, object]:
        calls.append((pipeline, arguments))
        if timeouts is not None:
            timeouts.append(timeout)
        if pipeline == "kit_preview":
            target = render.SPECIMEN if specimen else page_of(root)
            folder = volume / render.folder_name(
                "specimen" if specimen else "page", target
            )
            folder.mkdir(parents=True, exist_ok=True)
            shot = ("kit-" if specimen else "") + "375x812-light.png"
            (folder / shot).write_bytes(b"a picture")
            project = sum(each.get("owner", "project") == "project" for each in found)
            (folder / "measurements.json").write_text(
                json.dumps(
                    {
                        "run_id": run_id,
                        "role": "viewer",
                        "modes": ["light"],
                        "sizes": (arguments or {}).get("sizes"),
                        "pngs": [
                            {
                                "file": shot,
                                "size": "375x812",
                                "width": 375,
                                "height": 812,
                                "mode": "light",
                                "bytes": 10,
                            }
                        ],
                        "measurements": found,
                        "measurement_count": len(found),
                        "project_count": project,
                        "core_count": len(found) - project,
                        **(counts or {}),
                    }
                )
            )
        return {
            "run_id": "run-1" if pipeline == "chain" else "run-2",
            "request_id": request_id or "00000000-0000-4000-8000-00000000000a",
        }

    return run_job


def test_without_a_running_stack_it_refuses_and_starts_nothing(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    def stopped(*arguments: object, **options: object) -> dict[str, object]:
        calls.append(str(arguments[2]))
        raise RefusalError(
            [Refusal(codes.DEV_STACK_STOPPED, "stack", "stopped", "stopped", "up")]
        )

    monkeypatch.setattr("metrics_book.dev.stack.run_job", stopped)
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.no_stack"
    assert refusal["suggestion"] == "mb dev up --json"
    assert calls == ["chain"]


def test_a_target_that_is_neither_page_nor_report_is_refused_first(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        lambda *arguments, **options: pytest.fail("ran a job"),
    )
    result = CliRunner().invoke(app, ["kit", "preview", "../../etc", "--json"])

    assert result.exit_code == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.target"
    assert refusal["suggestion"].startswith("mb kit preview ")


def test_a_size_outside_the_list_is_a_usage_error(project: Path) -> None:
    result = CliRunner().invoke(
        app, ["kit", "preview", page_of(project), "--size", "1280x801"]
    )
    assert result.exit_code == 2


def test_it_runs_the_chain_then_the_job_and_lists_every_png(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[str, Mapping[str, object] | None]] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, calls, found=[])
    )
    target = page_of(project)
    result = CliRunner().invoke(
        app, ["kit", "preview", target, "--size", "375x812", "--json"]
    )

    assert result.exit_code == 0, result.output
    assert calls == [
        ("chain", None),
        ("kit_preview", {"target": target, "sizes": ["375x812"]}),
    ]
    document = json.loads(result.stdout)
    (png,) = document["pngs"]
    assert (png["size"], png["mode"]) == ("375x812", "light")
    assert png["path"].startswith(".metrics_book/state/kit-preview/page-")
    assert document["measurements"] == []
    # A shot of a page says what it leaves out, so nobody takes it for the whole.
    assert "filters" in document["not_drawn"]["parts"]
    assert document["not_drawn"]["top_band_measured"] is False
    said = CliRunner().invoke(app, ["kit", "preview", target])
    assert "does not measure the layout's top_band" in said.output


def test_each_measurement_is_a_refusal_with_size_mode_and_selector(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    finding = render.Measurement(
        codes.KIT_RENDER_TAP,
        "375x812",
        "light",
        "main > button",
        30.0,
        "A control is 30 px on its short side at 375; a target is 44 by 44.",
        "The kit component for it",
    ).to_json()
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        stand_in(project, [], found=[finding]),
    )
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])

    assert result.exit_code == 1
    document = json.loads(result.stdout)
    (refusal,) = document["refusals"]
    assert refusal["code"] == "kit.render.tap"
    assert refusal["field"] == "375x812 light main > button"
    assert refusal["value"] == 30.0
    assert document["pngs"]


def test_the_sizes_are_one_list() -> None:
    assert [size.value for size in Size] == list(render.SIZE_NAMES)
    assert render.SIZES == ((1920, 1080), (1280, 800), (768, 1024), (375, 812))
    assert render.parse_size("1280x801") is None


def test_contrast_is_the_palette_cores_own() -> None:
    assert vars(render)["contrast"] is colour.contrast
    assert vars(render)["over"] is colour.over


def test_a_colour_is_named_by_its_role_never_its_hex() -> None:
    roles = render.Roles({"ink": "#171b1e", "ink-muted": "#59636b"})
    assert roles.name("#171b1e") == "ink"
    assert roles.name("#5a646c") == "a colour near ink-muted"


@pytest.mark.parametrize(
    "target", ["../../etc/passwd", "a/../../b", "/abs/path", "..", "x/./y"]
)
def test_a_folder_name_never_leaves_its_parent(target: str) -> None:
    name = render.folder_name("page", target)
    assert "/" not in name and ".." not in name and name.startswith("page-")


def finding(code: str, owner: str = "project", field: str = "main > p") -> Any:
    return render.Measurement(
        code, "375x812", "light", field, 3.1, "A rule.", "A fix.", owner
    ).to_json()


def test_only_the_projects_findings_refuse_and_the_cores_are_information(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    core = finding(codes.KIT_RENDER_TAP, "core", "main > button.sort")
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, [], found=[core])
    )
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project)])
    assert result.exit_code == 0, result.output
    assert "core (info): kit.render.tap" in result.output
    assert "1 findings are the core's to fix" in result.output

    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    assert result.exit_code == 0, result.output
    (listed,) = json.loads(result.stdout)["measurements"]
    assert (listed["owner"], listed["severity"]) == ("core", "info")

    mine = finding(codes.KIT_RENDER_CONTRAST)
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, [], found=[mine, core])
    )
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    assert result.exit_code == 1
    document = json.loads(result.stdout)
    assert [each["code"] for each in document["refusals"]] == ["kit.render.contrast"]
    assert {each["severity"] for each in document["measurements"]} == {"error", "info"}


def test_the_headline_counts_every_finding_not_the_capped_list(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        stand_in(
            project,
            [],
            found=[finding(codes.KIT_RENDER_CONTRAST)],
            counts={"measurement_count": 640, "project_count": 600, "core_count": 40},
        ),
    )
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project)])
    assert result.exit_code == 1
    assert "600 render findings on" in result.output
    assert "40 findings are the core's to fix" in result.output


def test_a_failed_job_refuses_with_its_steps_code(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def failed(*arguments: object, **options: object) -> dict[str, object]:
        if arguments[2] == "chain":
            return {"run_id": "run-1"}
        raise RefusalError(
            [Refusal(codes.DEV_RUN_FAILED, "outcome", "failed", "Ended.", "Logs.")],
            details={
                "failed_step": "kit_preview",
                "failed_code": "kit_preview_target_unknown",
            },
        )

    monkeypatch.setattr("metrics_book.dev.stack.run_job", failed)
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    assert result.exit_code == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.failed"
    assert refusal["value"] == "kit_preview_target_unknown"


def test_a_failed_steps_code_outside_the_pattern_is_not_shown(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def failed(*arguments: object, **options: object) -> dict[str, object]:
        if arguments[2] == "chain":
            return {"run_id": "run-1"}
        raise RefusalError(
            [Refusal(codes.DEV_RUN_FAILED, "outcome", "failed", "Ended.", "Logs.")],
            details={"failed_code": "/etc/passwd"},
        )

    monkeypatch.setattr("metrics_book.dev.stack.run_job", failed)
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["value"] == "kit_preview"


def test_measurements_of_another_run_are_refused(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        stand_in(project, [], found=[], run_id="run-stale"),
    )
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    assert result.exit_code == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.failed"
    assert refusal["field"] == "measurements.json"
    assert refusal["value"] == "run-2"


def test_a_run_still_going_is_pending_and_the_suggestion_waits_for_it(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    request = "00000000-0000-4000-8000-0000000000b1"
    timeouts: list[int] = []

    def pending(*arguments: object, **options: object) -> dict[str, object]:
        timeouts.append(int(str(options["timeout"])))
        if arguments[2] == "chain":
            return {"run_id": "run-1"}
        raise RefusalError(
            [Refusal(codes.DEV_RUN_PENDING, "timeout", 1, "Still going.", "Logs.")],
            details={"request_id": request, "run_id": None},
        )

    monkeypatch.setattr("metrics_book.dev.stack.run_job", pending)
    target = page_of(project)
    result = CliRunner().invoke(app, ["kit", "preview", target, "--json"])
    assert result.exit_code == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.pending"
    assert refusal["value"] == request
    suggestion = f"mb kit preview {target} --request {request} --json"
    assert refusal["suggestion"] == suggestion
    # The job's budget, its wait for the api's SHA and a minute.
    assert timeouts == [900 + 60 + 60] * 2 == [render.WAIT_SECONDS] * 2

    calls: list[tuple[str, Mapping[str, object] | None]] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, calls, found=[])
    )
    result = CliRunner().invoke(
        app, ["kit", "preview", target, "--request", request, "--json"]
    )
    assert result.exit_code == 0, result.output
    # The same run: no chain and no second request.
    assert calls == [("kit_preview", None)]
    assert json.loads(result.stdout)["request_id"] == request


@pytest.mark.parametrize(
    "link",
    [
        ".metrics_book/state",
        ".metrics_book/state/kit-preview",
        "folder",
        "folder/measurements.json",
    ],
)
def test_a_link_under_the_state_folder_is_refused(
    project: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, link: str
) -> None:
    target = page_of(project)
    folder = f".metrics_book/state/kit-preview/{render.folder_name('page', target)}"
    path = project / link.replace("folder", folder)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "measurements.json").write_text('{"run_id": "run-2"}')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(elsewhere / path.name if path.name.endswith(".json") else elsewhere)

    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        lambda *arguments, **options: pytest.fail("ran a job"),
    )
    result = CliRunner().invoke(app, ["kit", "preview", target, "--json"])
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.symlink"
    assert refusal["field"] == path.relative_to(project).as_posix()
    assert refusal["suggestion"] == f"rm {refusal['field']}"


def test_a_png_planted_as_a_link_after_the_run_is_refused(
    project: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    inner = stand_in(project, [], found=[])
    target = page_of(project)
    folder = (
        project / ".metrics_book/state/kit-preview" / render.folder_name("page", target)
    )

    def planted(*arguments: object, **options: Any) -> dict[str, object]:
        out: dict[str, object] = inner(*arguments, **options)
        if arguments[2] == "kit_preview":
            (folder / "375x812-light.png").symlink_to(tmp_path / "secret")
        return out

    monkeypatch.setattr("metrics_book.dev.stack.run_job", planted)
    result = CliRunner().invoke(app, ["kit", "preview", target, "--json"])
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.symlink"


def folders(root: Path, jobs_volume: Path) -> tuple[Path, Path]:
    """The page's folder in the project and in the jobs container."""
    name = render.folder_name("page", page_of(root))
    return root / ".metrics_book/state/kit-preview" / name, jobs_volume / name


def listed(*files: str) -> str:
    return json.dumps({"run_id": "run-2", "pngs": [{"file": file} for file in files]})


def after_the_job(
    monkeypatch: pytest.MonkeyPatch,
    root: Path,
    wrote: Callable[[], object],
) -> Any:
    """mb kit preview --json of the page, where the job also did `wrote`."""
    inner = stand_in(root, [], found=[])

    def run_job(*arguments: object, **options: Any) -> dict[str, object]:
        out: dict[str, object] = inner(*arguments, **options)
        if arguments[2] == "kit_preview":
            wrote()
        return out

    monkeypatch.setattr("metrics_book.dev.stack.run_job", run_job)
    return CliRunner().invoke(app, ["kit", "preview", page_of(root), "--json"])


def test_only_the_measurements_and_listed_png_names_are_copied(
    project: Path, monkeypatch: pytest.MonkeyPatch, jobs_volume: Path
) -> None:
    host, held = folders(project, jobs_volume)

    def wrote() -> None:
        (held / "secret.txt").write_text("not a shot")
        (held / "many-375x812-light.png").write_bytes(b"not listed")
        (held / "evil.png").write_bytes(b"x")
        (held / "measurements.json").write_text(
            listed(
                "375x812-light.png",
                "375x812-light.png",
                "evil.png",
                "secret.txt",
                "../375x812-light.png",
                "/etc/375x812-light.png",
            )
        )

    result = after_the_job(monkeypatch, project, wrote)

    assert result.exit_code == 0, result.output
    assert sorted(each.name for each in host.iterdir()) == [
        "375x812-light.png",
        "measurements.json",
    ]
    assert (host / "375x812-light.png").read_bytes() == b"a picture"
    assert {each.stat().st_mode & 0o777 for each in host.iterdir()} == {0o600}
    assert {png["file"] for png in json.loads(result.stdout)["pngs"]} == {
        "375x812-light.png"
    }
    assert host.stat().st_mode & 0o777 == 0o700
    assert host.parent.stat().st_mode & 0o777 == 0o700


@pytest.mark.parametrize("name", ["375x812-light.png", "measurements.json"])
def test_a_link_in_the_jobs_folder_is_refused_and_not_kept(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    jobs_volume: Path,
    tmp_path: Path,
    name: str,
) -> None:
    host, held = folders(project, jobs_volume)
    secret = tmp_path / "secret"
    secret.write_text(listed())

    def wrote() -> None:
        (held / name).unlink()
        (held / name).symlink_to(secret)

    result = after_the_job(monkeypatch, project, wrote)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.symlink"
    assert refusal["field"].startswith("/data/kit-preview/page-")
    assert refusal["field"].endswith(name)
    assert not (host / name).exists() and not (host / name).is_symlink()
    assert not list(host.glob(".copy-*"))


@pytest.mark.parametrize(
    ("name", "size"),
    [
        ("375x812-light.png", 5 * 1024 * 1024 + 1),
        ("measurements.json", 16 * 1024 * 1024 + 1),
    ],
)
def test_a_file_over_its_limit_is_not_kept(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    jobs_volume: Path,
    name: str,
    size: int,
) -> None:
    host, held = folders(project, jobs_volume)

    def wrote() -> None:
        os.truncate(held / name, size)

    result = after_the_job(monkeypatch, project, wrote)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["field"]) == ("kit.preview.failed", name)
    assert not (host / name).exists()


def test_a_folder_in_place_of_a_file_is_never_made_here(
    project: Path, monkeypatch: pytest.MonkeyPatch, jobs_volume: Path
) -> None:
    host, held = folders(project, jobs_volume)

    def wrote() -> None:
        (held / "375x812-light.png").unlink()
        (held / "375x812-light.png").mkdir()
        (held / "375x812-light.png" / "inside").symlink_to("/")

    result = after_the_job(monkeypatch, project, wrote)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.failed"
    assert [each.name for each in host.iterdir()] == ["measurements.json"]


def sent(*members: tuple[str, bytes]) -> bytes:
    """A tar stream of these members, each a name and a tar type."""
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        for name, kind in members:
            member = tarfile.TarInfo(name)
            member.type = kind
            member.linkname = "measurements.json"
            archive.addfile(member)
    return stream.getvalue()


def huge_size() -> bytes:
    """A member whose extended header gives it a size no file has."""
    member = tarfile.TarInfo("measurements.json")
    member.pax_headers = {"size": "9" * 30}
    return member.tobuf(tarfile.PAX_FORMAT) + bytes(1024)


def chained_names() -> bytes:
    """Long-name headers that only ever name another header."""
    name = tarfile.TarInfo("././@LongLink")
    name.type = tarfile.GNUTYPE_LONGNAME
    name.size = 0
    return name.tobuf(tarfile.GNU_FORMAT) * 5000


@pytest.mark.parametrize(
    ("stream", "code"),
    [
        (b"", "kit.preview.failed"),
        (b"not a tar stream", "kit.preview.failed"),
        (sent(("other.json", tarfile.REGTYPE)), "kit.preview.failed"),
        (sent(("../measurements.json", tarfile.REGTYPE)), "kit.preview.failed"),
        (
            sent(
                ("measurements.json", tarfile.REGTYPE),
                ("measurements.json", tarfile.REGTYPE),
            ),
            "kit.preview.failed",
        ),
        (sent(("measurements.json", tarfile.FIFOTYPE)), "kit.preview.failed"),
        (sent(("measurements.json", tarfile.LNKTYPE)), "kit.preview.symlink"),
        (huge_size(), "kit.preview.failed"),
        (chained_names(), "kit.preview.failed"),
    ],
    ids=[
        "empty",
        "not-tar",
        "other-name",
        "parent",
        "two",
        "fifo",
        "hard-link",
        "huge-size",
        "chained-names",
    ],
)
def test_a_stream_that_is_not_the_one_file_leaves_nothing(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    jobs_volume: Path,
    stream: bytes,
    code: str,
) -> None:
    host, _ = folders(project, jobs_volume)
    monkeypatch.setattr(
        "metrics_book.dev.stack.jobs_copier",
        lambda *arguments: lambda source, most: stream,
    )

    result = after_the_job(monkeypatch, project, lambda: None)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == code
    assert list(host.iterdir()) == []


@pytest.mark.parametrize(
    ("error", "why"),
    [
        (CaptureTooLargeError("stopped"), "larger than the 16777216 bytes"),
        (CaptureTimeoutError("The local command timed out."), "timed out"),
        (DevError("The local command exited with 1"), "exited with 1"),
    ],
    ids=["too-large", "timeout", "docker"],
)
def test_a_copy_that_fails_says_why(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    jobs_volume: Path,
    error: DevError,
    why: str,
) -> None:
    host, _ = folders(project, jobs_volume)

    def failed(source: str, most: int) -> bytes:
        raise error

    monkeypatch.setattr("metrics_book.dev.stack.jobs_copier", lambda *arguments: failed)

    result = after_the_job(monkeypatch, project, lambda: None)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.failed"
    assert why in refusal["message"]
    assert list(host.iterdir()) == []


def test_more_pngs_than_one_run_shoots_are_refused(
    project: Path, monkeypatch: pytest.MonkeyPatch, jobs_volume: Path
) -> None:
    host, held = folders(project, jobs_volume)
    names = [f"{width}x812-light.png" for width in range(100, 125)]

    def wrote() -> None:
        (held / "measurements.json").write_text(listed(*names))

    result = after_the_job(monkeypatch, project, wrote)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["value"]) == ("kit.preview.failed", 25)
    assert [each.name for each in host.iterdir()] == ["measurements.json"]


def test_earlier_shots_are_removed_before_the_job_runs(
    project: Path, monkeypatch: pytest.MonkeyPatch, jobs_volume: Path
) -> None:
    host, _ = folders(project, jobs_volume)
    host.mkdir(parents=True)
    for name in ("768x1024-dark.png", "none-375x812-light.png", "measurements.json"):
        (host / name).write_text("stale")
    (host / "notes.txt").write_text("mine")
    seen: list[list[str]] = []

    result = after_the_job(
        monkeypatch,
        project,
        lambda: seen.append(sorted(each.name for each in host.iterdir())),
    )

    assert result.exit_code == 0, result.output
    assert seen == [["notes.txt"]]
    assert sorted(each.name for each in host.iterdir()) == [
        "375x812-light.png",
        "measurements.json",
        "notes.txt",
    ]


@pytest.mark.skipif(os.geteuid() == 0, reason="root writes any folder")
@pytest.mark.parametrize("folder", ["state", "target"])
def test_a_folder_mb_cannot_write_is_refused_before_any_job(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    jobs_volume: Path,
    folder: str,
) -> None:
    # As an earlier dev stack on Linux left it: root's, 0755, to the person.
    host, _ = folders(project, jobs_volume)
    locked = host if folder == "target" else host.parent
    locked.mkdir(parents=True)
    locked.chmod(0o500)
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        lambda *arguments, **options: pytest.fail("ran a job"),
    )
    try:
        result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    finally:
        locked.chmod(0o700)

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["value"]) == ("kit.preview.failed", "unwritable")
    assert refusal["field"] == ".metrics_book/state/kit-preview"
    assert refusal["suggestion"] == "rm -r .metrics_book/state/kit-preview"
    assert "sudo" in refusal["rule"]


def test_a_translucent_ground_is_named_by_its_role() -> None:
    """Dark worse-soft is #d98a801f: drawn over surface it is a colour of its
    own, and the finding names worse-soft, not "a colour near" another role."""
    dark = {
        "surface": "#191e22",
        "ink": "#edf0f2",
        "ink-muted": "#8a949c",
        "chart-grid": "#3a4047",
        "worse": "#d98a80",
        "worse-soft": "#d98a801f",
    }
    badge = {
        "selector": "span.badge",
        "colour": "#3a4047ff",
        "ground": {"layers": ["#d98a801f", "#191e22ff"], "open": False},
        "size": 12,
        "weight": 400,
    }
    found = render.shot_findings([{"texts": [badge]}], dark, 375, 812, "dark")
    (contrast,) = [each for each in found if each.code == codes.KIT_RENDER_CONTRAST]
    assert contrast.rule.startswith("chart-grid on worse-soft is")
    assert "near" not in contrast.rule
    assert render.Roles(dark).name("#d98a80") == "worse"


def test_a_frame_that_failed_to_measure_is_a_finding(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    found = render.shot_findings(
        [{"texts": []}, {"unmeasured": True, "frame": 1, "child": True}],
        {"ink": "#171b1e"},
        768,
        1024,
        "dark",
        zoomed=[{"unmeasured": True, "frame": 0, "child": False}],
    )
    errors = [each for each in found if each.code == codes.KIT_RENDER_ERROR]
    # Nothing in an unmeasured frame was checked, so it never passes, the
    # page's own frame included.
    assert [(each.field, each.owner) for each in errors] == [
        ("frame 1", "project"),
        ("the page", "project"),
    ]
    assert "768x1024 dark" in errors[0].rule
    assert "mb kit preview" in str(errors[1].suggestion)
    assert "768x1024-dark.png" in str(errors[1].suggestion)

    # A document that tags it core refuses all the same: an unmeasured frame
    # is never information.
    tagged = {**errors[1].to_json(), "owner": "core", "severity": "info"}
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, [], found=[tagged])
    )
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project), "--json"])
    assert result.exit_code == 1, result.output
    (refused,) = json.loads(result.stdout)["refusals"]
    assert refused["code"] == codes.KIT_RENDER_ERROR
    assert refused["field"] == "768x1024 dark the page"
    assert refused["suggestion"]
    result = CliRunner().invoke(app, ["kit", "preview", page_of(project)])
    assert result.exit_code == 1
    assert "no render findings" not in result.output


def test_a_console_error_carries_a_suggestion_and_its_owner() -> None:
    found = render.shot_findings(
        [{"texts": []}],
        {"ink": "#171b1e"},
        1280,
        800,
        "light",
        errors=["TypeError: x is undefined"],
        core_errors=["Failed to load the shell's font"],
    )
    errors = [
        (each.value, each.owner, bool(each.suggestion))
        for each in found
        if each.code == codes.KIT_RENDER_ERROR
    ]
    assert errors == [
        ("TypeError: x is undefined", "project", True),
        ("Failed to load the shell's font", "core", True),
    ]
    (mine,) = [each for each in found if each.owner == "project"]
    assert "1280x800-light.png" in str(mine.suggestion)


def test_a_declared_series_count_is_read_and_fills_are_never_counted() -> None:
    roles = render.Roles({"ink": "#171b1e"})
    colours = [f"#{n:02x}2030ff" for n in range(12)]
    # A declared count stands for the chart: twelve colours, one series.
    declared = {"named": True, "alternative": True, "series": 1}
    assert list(render.chart_findings({"charts": [declared]}, roles, "1x1", "x")) == []
    fired = list(
        render.chart_findings(
            {
                "charts": [
                    {
                        "named": True,
                        "alternative": True,
                        "series": {"lines": colours, "colours": colours},
                    }
                ]
            },
            roles,
            "1280x800",
            "light",
        )
    )
    assert [each.value for each in fired] == [12]
    assert "data-mb-series" in str(fired[0].suggestion)
    quiet = list(
        render.chart_findings(
            {
                "charts": [
                    {
                        "named": True,
                        "alternative": True,
                        "series": {"lines": colours[:2] * 6, "colours": colours},
                    }
                ]
            },
            roles,
            "1280x800",
            "light",
        )
    )
    assert quiet == []


def test_the_specimen_shoots_the_kit_and_sign_in_through_the_same_job(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[str, Mapping[str, object] | None]] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        stand_in(project, calls, found=[], specimen=True),
    )
    result = CliRunner().invoke(
        app, ["kit", "preview", "--specimen", "--size", "375x812", "--json"]
    )

    assert result.exit_code == 0, result.output
    assert calls == [
        ("chain", None),
        ("kit_preview", {"target": render.SPECIMEN, "sizes": ["375x812"]}),
    ]
    document = json.loads(result.stdout)
    assert document["kind"] == "specimen"
    (png,) = document["pngs"]
    assert (
        png["path"] == ".metrics_book/state/kit-preview/specimen/kit-375x812-light.png"
    )


def test_a_target_with_the_specimen_is_a_usage_error(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[str, Mapping[str, object] | None]] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, calls, found=[])
    )
    both = CliRunner().invoke(
        app, ["kit", "preview", page_of(project), "--specimen", "--json"]
    )
    neither = CliRunner().invoke(app, ["kit", "preview", "--json"])

    assert (both.exit_code, neither.exit_code) == (2, 2)
    assert json.loads(both.stdout)["refusals"][0]["code"] == codes.USAGE_CONFLICT
    assert json.loads(neither.stdout)["refusals"][0]["code"] == codes.USAGE
    assert calls == []


def test_a_page_preview_at_a_width_is_the_jobs_shot_of_that_size(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[str, Mapping[str, object] | None]] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, calls, found=[])
    )
    target = page_of(project)
    result = CliRunner().invoke(
        app, ["page", "preview", target, "--width", "768", "--json"]
    )

    assert result.exit_code == 0, result.output
    assert calls == [
        ("chain", None),
        ("kit_preview", {"target": target, "sizes": ["768x1024"]}),
    ]
    assert json.loads(result.stdout)["pngs"]


@pytest.mark.parametrize(
    ("options", "code", "suggestion"),
    [
        (["--width", "400"], "usage", "--width 375 --json"),
        (["--width", "375", "--png"], "usage.conflict", "--width 375 --json"),
        (["--width", "375", "--theme", "dark"], "usage.conflict", "--width 375"),
        (["--png", "--request", "x"], "usage.conflict", "--png --json"),
    ],
)
def test_a_page_preview_that_cannot_be_drawn_is_refused_before_any_job(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    options: list[str],
    code: str,
    suggestion: str,
) -> None:
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        lambda *arguments, **named: pytest.fail("ran a job"),
    )
    result = CliRunner().invoke(
        app, ["page", "preview", page_of(project), *options, "--json"]
    )

    assert result.exit_code == 2, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == code
    assert suggestion in refusal["suggestion"]


def test_a_page_preview_of_no_page_names_one(project: Path) -> None:
    result = CliRunner().invoke(
        app, ["page", "preview", "_nav", "--width", "375", "--json"]
    )

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.target"


def band(taken: float, *rows: str) -> dict[str, Any]:
    """The facts a fill page's shot gives of the rows over its block."""
    return {
        "band": {
            "root_px": 16,
            "band": taken,
            "body": {"width": 375, "height": 812 - taken},
            "rows": [{"name": name, "height": 44} for name in rows],
        }
    }


def test_rows_over_the_layouts_top_band_are_noted() -> None:
    fill = resolve_layout("fill")

    record, noted = render.top_band(fill, band(169, "bar", "tabs"), 375, 812, "light")

    assert record == {
        "layout": "fill",
        "width": "phone",
        "band_px": 169,
        "body": {"width": 375, "height": 643},
        "top_band": "10rem",
        "top_band_px": 160,
        "rows": [{"name": "bar", "height": 44}, {"name": "tabs", "height": 44}],
    }
    (note,) = noted
    assert (note.code, note.size, note.value) == (
        "pages.top_band_over",
        "375x812",
        169,
    )
    for said in ("375 px", "169 px", "10rem (160 px)", "bar 44 px, tabs 44 px"):
        assert said in note.rule
    assert note.to_json()["severity"] == "warning"
    assert "mb layouts new <name> --extends fill" in str(note.suggestion)


@pytest.mark.parametrize(
    ("layout", "facts", "measured"),
    [
        ("fill", band(160, "bar"), True),
        # Nothing drawn over the block, and a page that scrolls.
        ("fill", {"band": None}, False),
        ("standard", band(400, "controls"), False),
    ],
)
def test_no_note_within_the_band_or_without_one(
    layout: str, facts: dict[str, Any], measured: bool
) -> None:
    record, noted = render.top_band(resolve_layout(layout), facts, 375, 812, "light")

    assert (record is not None, noted) == (measured, [])


def test_a_note_is_listed_and_never_refuses(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, noted = render.top_band(
        resolve_layout("fill"), band(169, "bar"), 375, 812, "light"
    )
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job",
        stand_in(
            project,
            [],
            found=[noted[0].to_json()],
            counts={"project_count": 0, "core_count": 0},
        ),
    )
    target = page_of(project)
    result = CliRunner().invoke(app, ["page", "preview", target, "--width", "375"])

    assert result.exit_code == 0, result.output
    assert "note: pages.top_band_over 375x812: " in result.output
    assert "the core's to fix" not in result.output
