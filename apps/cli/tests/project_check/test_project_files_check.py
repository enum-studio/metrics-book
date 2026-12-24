"""mb check reads a project's files as the api does, so a project that passes it
does not refuse to start: a service account whose source_cidrs holds a range of
/0, which is every address and so limits nothing, fails it."""

import json
from pathlib import Path

import pytest
import testkit
import yaml
from cli_support import Repository
from project_check_support import choose_review_owner
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.project_files import main
from metrics_book.cli import app

ACCOUNT = """\
- name: agent_readonly
  owner: data@example.com
  roles: [ops_reader]
  attributes: {{}}
  credential_kinds: [key_pair]
  max_key_age_days: 90
  source_cidrs: [{ranges}]
"""


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    # Temporary projects inside a worktree must not discover the core repository.
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    testkit.project(tmp_path / "acme", "acme")
    choose_review_owner(tmp_path / "acme")
    monkeypatch.chdir(tmp_path / "acme")
    return tmp_path / "acme"


@pytest.mark.parametrize(
    ("cron", "expected"),
    [
        ("0 0 31 2 *", 1),
        ("0 0 29 2 *", 0),
        ("0 0 1 * 1", 0),
    ],
)
def test_project_check_requires_a_schedulable_cron(
    project: Path,
    cron: str,
    expected: int,
    capsys: pytest.CaptureFixture[str],
) -> None:
    path = project / "stack.yml"
    stack = yaml.safe_load(path.read_text())
    stack["checks"] = {"off": []}
    stack["schedules"] = [{"job": "chain", "cron": cron, "max_wait_seconds": 600}]
    path.write_text(yaml.safe_dump(stack))
    assert main([str(path)]) == expected
    if expected:
        assert "schedules[0].cron" in capsys.readouterr().out


@pytest.mark.parametrize(
    "range_",
    [
        "0.0.0.0/0",
        "10.0.0.0/0",
        "::/0",
        "2001:db8::/0",
        "0.0.0.0/1",
        "::/1",
        "::ffff:0:0/96",
    ],
)
def test_a_range_that_covers_too_much_fails_mb_check(
    project: Path, range_: str, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "access/service_accounts.yml").write_text(
        ACCOUNT.format(ranges=f"10.0.0.0/8, '{range_}'")
    )

    assert main([str(project / "access/service_accounts.yml")]) == 1
    output = capsys.readouterr().out
    assert "access/service_accounts.yml: [0].source_cidrs[1]" in output
    assert "covers too much of the internet" in output


def test_the_widest_ranges_allowed_pass(project: Path) -> None:
    (project / "access/service_accounts.yml").write_text(
        ACCOUNT.format(ranges="'0.0.0.0/8', '2001::/16', '10.0.0.0/8'")
    )

    assert main([str(project / "access/service_accounts.yml")]) == 0


def test_a_reserved_pipeline_package_fails_the_project_check(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    import json

    package = project / "pipelines/records"
    package.mkdir(parents=True)
    source = package / "__init__.py"
    source.write_text("")

    assert main([str(source)]) == 1
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [finding["code"] for finding in findings] == ["pipelines.reserved_name"]
    source.unlink()
    assert main([str(project / "stack.yml")]) == 0


def test_a_file_that_does_not_parse_is_reported_with_its_line(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (project / "access/service_accounts.yml").write_text(
        "- name: analyst\n  roles: [\n"
    )

    assert main([str(project / "access/service_accounts.yml")]) == 1
    output = capsys.readouterr().out
    assert "access/service_accounts.yml" in output
    assert "line" in output


def test_the_check_runs_for_a_changed_project_file_alone(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Without --all, as after an edit: mb init committed the project, and this
    # access file is the one change. Only project_files is registered: the
    # selection of the other checks is not what this proves.
    registry.load_checks()
    monkeypatch.setattr(
        registry,
        "_checks",
        [check for check in registry._checks if check.name == "project_files"],
    )
    (project / "access/service_accounts.yml").write_text(
        ACCOUNT.format(ranges="'::/0'")
    )

    result = CliRunner().invoke(app, ["check", "--json"])

    assert result.exit_code != 0
    assert "project_files" in result.stdout


@pytest.mark.parametrize("job", ["backup", "retention"])
def test_project_check_refuses_a_maintenance_gap_with_a_full_refusal(
    project: Path, job: str, capsys: pytest.CaptureFixture[str]
) -> None:
    import json

    path = project / "stack.yml"
    stack = yaml.safe_load(path.read_text())
    stack["checks"] = {"off": []}
    stack["schedules"] = [{"job": job, "cron": "0 0 1 1 *", "max_wait_seconds": 600}]
    path.write_text(yaml.safe_dump(stack))
    assert main([str(path)]) == 1
    refusal = json.loads(capsys.readouterr().out)
    assert refusal["code"] == "maintenance_schedule_gap"
    assert refusal["field"] == "schedules[0].cron"
    assert refusal["value"] == "0 0 1 1 *"
    assert "daily" in refusal["rule"] and refusal["suggestion"]


@pytest.mark.parametrize("job", ["backup", "retention"])
def test_maintenance_wait_is_at_most_one_day(
    project: Path, job: str, capsys: pytest.CaptureFixture[str]
) -> None:
    import json

    path = project / "stack.yml"
    stack = yaml.safe_load(path.read_text())
    stack["checks"] = {"off": []}
    stack["schedules"] = [
        {"job": job, "cron": "0 2 * * *", "max_wait_seconds": 315360000}
    ]
    path.write_text(yaml.safe_dump(stack))
    assert main([str(path)]) == 1
    refusal = json.loads(capsys.readouterr().out)
    assert refusal["code"] == "maintenance_schedule_wait"
    assert refusal["field"] == "schedules[0].max_wait_seconds"
    assert refusal["value"] == "315360000"
    assert "86400" in refusal["rule"] and refusal["suggestion"]


@pytest.mark.parametrize(
    ("job", "sources", "code", "suggestion"),
    [
        ("load", ["shop"], None, ""),
        ("nightly", ["shop"], None, ""),
        ("load", ["shop", "shpo"], "schedule_source_unknown", "Use shop"),
        ("nightly", ["zzz"], "schedule_source_unknown", "Use one of: "),
        ("chain", ["shop"], "schedule_sources_job", "schedule the job load"),
        ("backup", ["shop"], "schedule_sources_job", "schedule the job load"),
    ],
)
def test_a_schedule_names_sources_the_project_has(
    project: Path,
    job: str,
    sources: list[str],
    code: str | None,
    suggestion: str,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import json

    package = project / "pipelines/shop"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("import dlt\n")
    path = project / "stack.yml"
    stack = yaml.safe_load(path.read_text())
    stack["checks"] = {"off": []}
    stack["schedules"] = [
        {
            "job": job,
            "cron": "5 1 * * *",
            "max_wait_seconds": 600,
            "sources": sources,
        }
    ]
    path.write_text(yaml.safe_dump(stack))
    assert main([str(path)]) == (0 if code is None else 1)
    if code is None:
        return
    refusal = json.loads(capsys.readouterr().out)
    assert (refusal["code"], refusal["field"]) == (code, "schedules[0].sources")
    assert suggestion in refusal["suggestion"]


@pytest.mark.parametrize("retired", [False, True])
def test_record_retirement_is_refused_through_project_check(
    project: Path, retired: bool, capsys: pytest.CaptureFixture[str]
) -> None:
    repository = Repository(project)
    repository.write(
        "records/customer_note.yml",
        yaml.safe_dump(
            {
                "entity": "customers.customer_id",
                "key": "customers.customer_id",
                "fields": [{"name": "note", "type": "text", "max": 100}],
                "edit": "own",
                "publish": True,
            }
        ),
    )
    repository.commit("Publish records")
    path = project / "records/customer_note.yml"
    if retired:
        path.unlink()
    else:
        path.write_text(path.read_text().replace("publish: true", "publish: false"))
    assert main([str(path)]) == 1
    finding = json.loads(capsys.readouterr().out)
    assert finding["code"] == "records.drop_required"
    assert finding["field"] == "records.customer_note.publish"
    assert finding["value"] == "raw_records.customer_note"
