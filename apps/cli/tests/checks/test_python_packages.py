from pathlib import Path

import pytest
import testkit

from metrics_book.checks.python_packages import CONSTRAINTS, check_root
from metrics_book.checks.registry import checks_for

HASH = " --hash=sha256:" + "a" * 64


def test_optional_and_compiled_lock(tmp_path: Path) -> None:
    assert check_root(tmp_path) == []
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text(
        "# uv pip compile\nboltons==24.0.0 \\\n    "
        + HASH
        + "\n    # via requirements.in\n"
    )
    assert check_root(tmp_path) == []


def test_required_check_covers_every_project_change(tmp_path: Path) -> None:
    (tmp_path / "stack.yml").touch()
    found = checks_for([tmp_path / "pipelines/requirements.lock"], all=False)
    assert any(check.name == "python_packages" and check.required for check in found)


def test_constraints_are_runner_runtime_closure() -> None:
    constraints = CONSTRAINTS.read_text()
    assert "dlt==1.31.0\n" in constraints
    assert "psycopg-binary==3.3.10\n" in constraints
    assert "pytest==" not in constraints


def test_lock_is_checked_without_a_stack_file(tmp_path: Path) -> None:
    import subprocess
    import sys

    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text("--index-url https://example.invalid\n")
    for directory in (False, True):
        if directory:
            (tmp_path / "stack.yml").mkdir()
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book.checks.python_packages",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 1
        assert "python_packages.invalid_requirement" in result.stdout


def test_runner_lock_triggers_asset_sync() -> None:
    checks = checks_for([Path("uv.lock")], all=False)
    assert any("sync_assets.py" in " ".join(check.argv) for check in checks)


def test_project_python_lock_is_scanned() -> None:
    from metrics_book.checks.builtin import is_lockfile

    assert not is_lockfile(Path("pipelines/requirements.lock"))


def test_compiler_refuses_architecture_specific_dependencies(tmp_path: Path) -> None:
    tmp_path = testkit.project(tmp_path / "project", "compiler_probe")

    import subprocess

    from metrics_book.checks.python_packages import compile_command

    (tmp_path / "pipelines").mkdir(exist_ok=True)
    (tmp_path / "pipelines/requirements.in").write_text(
        'boltons==24.0.0 ; platform_machine == "x86_64"\n'
    )
    lock = tmp_path / "pipelines/requirements.lock"
    lock.write_text("# retain this reviewed lock\n")
    result = subprocess.run(
        ["sh", "-c", compile_command()],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "python_packages.architecture_differs" in result.stdout
    assert lock.read_text() == "# retain this reviewed lock\n"


def test_compiler_refuses_missing_input_and_a_core_conflict(tmp_path: Path) -> None:
    from metrics_book.python_packages_lock import compile_lock

    (tmp_path / "pipelines").mkdir()
    lock = tmp_path / "pipelines/requirements.lock"
    lock.write_text("# reviewed lock\n")
    for content, code in ((None, "input_missing"), ("dlt==0.0.1\n", "compile_failed")):
        if content:
            (tmp_path / "pipelines/requirements.in").write_text(content)
        result = compile_lock(tmp_path, dry_run=False)
        assert result["refusals"][0]["code"] == f"python_packages.{code}"
        assert lock.read_text() == "# reviewed lock\n"


def test_constraints_target_the_linux_jobs_image() -> None:
    assert "pywin32==" not in CONSTRAINTS.read_text()


def test_scanner_invocation_selects_the_requirements_format(tmp_path: Path) -> None:
    from metrics_book.checks.registry import invocations

    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.touch()
    (check,) = [
        check
        for check in checks_for([path], all=True)
        if check.name == "osv_python_packages"
    ]
    (invocation,) = invocations(check, [path])
    assert invocation.argv == (
        "osv-scanner",
        "scan",
        "source",
        f"--lockfile=requirements.txt:{path}",
    )


def test_directory_recovery_preserves_the_refused_input(tmp_path: Path) -> None:
    tmp_path = testkit.project(tmp_path / "project", "compiler_probe")

    import subprocess

    lock = tmp_path / "pipelines/requirements.lock"
    (tmp_path / "pipelines/requirements.in").write_text("")
    lock.mkdir(parents=True)
    (lock / "retained.txt").write_text("invented input")
    (finding,) = check_root(tmp_path)
    result = subprocess.run(
        ["sh", "-c", str(finding["suggestion"])],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert lock.is_file() and check_root(tmp_path) == []
    (retained,) = (tmp_path / ".metrics_book/state").glob("refused_lock_*/retained.txt")
    assert retained.read_text() == "invented input"


def test_replacing_an_invalid_lock_reports_the_change(tmp_path: Path) -> None:
    from metrics_book.python_packages_lock import compile_lock

    lock = tmp_path / "pipelines/requirements.lock"
    lock.parent.mkdir()
    lock.write_text("--index-url https://example.invalid\n")
    (lock.parent / "requirements.in").write_text("")
    result = compile_lock(tmp_path, dry_run=False)
    assert result["refusals"] == []
    assert result["changed"] is True
    assert lock.read_text() == ""


def test_removing_the_optional_lock_does_not_scan_a_missing_file(
    tmp_path: Path,
) -> None:
    from metrics_book.checks.registry import invocations

    path = tmp_path / "pipelines/requirements.lock"
    (check,) = [
        check
        for check in checks_for([path], all=True)
        if check.name == "osv_python_packages"
    ]
    assert invocations(check, [path]) == []


def test_refusal_names_the_real_core_constraints_file(tmp_path: Path) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text("boltons\n")
    (finding,) = check_root(tmp_path)
    assert str(CONSTRAINTS.resolve()) in str(finding["rule"])


def test_compiler_preserves_lock_when_input_is_missing(tmp_path: Path) -> None:
    from metrics_book.python_packages_lock import compile_lock

    lock = tmp_path / "pipelines/requirements.lock"
    lock.parent.mkdir()
    lock.write_text("# reviewed lock\n")
    result = compile_lock(tmp_path, dry_run=False)
    assert result["refusals"][0]["code"] == "python_packages.input_missing"
    assert lock.read_text() == "# reviewed lock\n"


@pytest.mark.parametrize("requirement", ["awscli==1.27.0", "tabulate==0.8.0"])
def test_compiler_reports_core_conflicts(tmp_path: Path, requirement: str) -> None:
    import shlex

    from metrics_book.python_packages_lock import compile_lock

    source = tmp_path / "pipelines/requirements.in"
    source.parent.mkdir()
    source.write_text(requirement + "\n")
    lock = source.with_suffix(".lock")
    lock.write_text("# reviewed lock\n")
    result = compile_lock(tmp_path, dry_run=False)
    refusal = result["refusals"][0]
    assert refusal["code"] == "python_packages.compile_failed"
    assert refusal["value"] == "uv exited with code 1"
    assert "--constraint" in refusal["suggestion"]
    argv = shlex.split(refusal["suggestion"])
    assert "--exclude-newer" not in argv
    # The flag wins over UV_PRERELEASE=allow in the environment.
    assert argv[argv.index("--prerelease") + 1] == "if-necessary-or-explicit"
    assert lock.read_text() == "# reviewed lock\n"


def test_compiler_names_missing_uv(tmp_path: Path, monkeypatch) -> None:
    from metrics_book.python_packages_lock import compile_lock

    source = tmp_path / "pipelines/requirements.in"
    source.parent.mkdir()
    source.write_text("boltons==24.0.0\n")
    monkeypatch.setenv("PATH", str(tmp_path))
    result = compile_lock(tmp_path, dry_run=False)
    assert result["refusals"][0]["code"] == "python_packages.uv_missing"
    assert "Install uv" in result["refusals"][0]["suggestion"]


@pytest.mark.parametrize("subfolder", [False, True])
def test_suggestion_finds_the_project_and_json_is_optional(
    tmp_path: Path, subfolder: bool
) -> None:
    import json
    import subprocess
    import sys

    root = testkit.project(tmp_path / "project", "compiler_probe")
    source = root / "pipelines/requirements.in"
    source.write_text("boltons==24.0.0\n")
    lock = source.with_suffix(".lock")
    lock.write_text("--find-links /outside\n")
    (finding,) = check_root(root)
    assert finding["suggestion"] == "mb python-packages-lock --json"
    cwd = source.parent if subfolder else root
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), *finding["suggestion"].split()[1:]],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert json.loads(result.stdout)["packages"] == 1
    assert check_root(root) == []
    assert not (source.parent / "pipelines").exists()
    human = subprocess.run(
        [
            str(Path(sys.executable).with_name("mb")),
            "python-packages-lock",
            "--dry-run",
        ],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    assert human.returncode == 0, human.stdout + human.stderr
    assert "1 package" in human.stdout and not human.stdout.startswith("{")
    help_result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), "python-packages-lock", "--help"],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    assert help_result.returncode == 0
    assert "requirements.in" in help_result.stdout
    assert "24 hours" in help_result.stdout


def test_directory_drops_are_a_refusal(tmp_path: Path) -> None:
    import subprocess

    from metrics_book.project.warehouse_drops import DropsError, load_drops

    (tmp_path / "warehouse_drops.yml").mkdir()
    with pytest.raises(DropsError) as caught:
        load_drops(tmp_path)
    refusal = caught.value.refusal
    assert refusal.code == "warehouse_drops.invalid"
    assert refusal.field == "warehouse_drops.yml"
    fixed = subprocess.run(
        ["sh", "-c", refusal.suggestion],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert fixed.returncode == 0, fixed.stderr
    assert load_drops(tmp_path) == ()


def test_build_and_project_check_refuse_directory_drops(tmp_path: Path) -> None:
    import json
    import subprocess
    import sys

    root = testkit.project(tmp_path / "project", "drops_probe")
    (root / "warehouse_drops.yml").mkdir()
    commands = (
        [str(Path(sys.executable).with_name("mb")), "build", "--json"],
        [
            sys.executable,
            "-I",
            "-m",
            "metrics_book.checks.project_files",
            str(root / "stack.yml"),
        ],
    )
    for command in commands:
        result = subprocess.run(
            command, cwd=root, capture_output=True, text=True, check=False
        )
        assert result.returncode == 1, result.stdout + result.stderr
        document = json.loads(result.stdout)
        finding = document["refusals"][0] if "refusals" in document else document
        if command[1] == "build":
            assert finding["code"] == "project.input_type"
            assert finding["field"] == "warehouse_drops.yml"
            assert finding["value"] == "directory"
            assert "Move the blocking" in finding["suggestion"]
        else:
            assert finding["code"] == "warehouse_drops.invalid"
            assert "mv warehouse_drops.yml" in finding["suggestion"]


def test_compile_failure_names_constraints_without_uv_text(tmp_path: Path) -> None:
    from metrics_book.python_packages_lock import compile_lock

    source = tmp_path / "pipelines/requirements.in"
    source.parent.mkdir()
    source.write_text("tabulate==0.8.0\n")
    result = compile_lock(tmp_path, dry_run=False)
    (finding,) = result["refusals"]
    assert finding["value"] == "uv exited with code 1"
    assert finding["rule"] == (
        "uv could not resolve pipelines/requirements.in with the core's constraints "
        f"at {CONSTRAINTS.resolve()}; "
        "--no-config skips required-version; run the suggestion to see why"
    )
    assert "tabulate" not in str(result)


def test_compile_failure_suggestion_explains_without_writing_lock(
    tmp_path: Path,
) -> None:
    import shlex
    import subprocess

    from metrics_book.python_packages_lock import compile_lock

    root = tmp_path / "project with spaces"
    source = root / "pipelines/requirements.in"
    source.parent.mkdir(parents=True)
    source.write_text("tabulate==0.8.0\n")
    lock = source.with_suffix(".lock")
    original = b"# reviewed lock\r\n"
    lock.write_bytes(original)
    (finding,) = compile_lock(root, dry_run=False)["refusals"]
    command = finding["suggestion"]
    argv = shlex.split(command)
    assert "pip" in argv and "compile" in argv
    assert str(source.resolve()) in argv
    assert argv[argv.index("--constraint") + 1] == str(CONSTRAINTS.resolve())
    assert "-o" not in argv and "--output-file" not in argv
    for requirement, exit_code, explanation in (
        ("tabulate==0.8.0\n", 1, "No solution found"),
        ("boltons==24.0.0\n", 0, "boltons==24.0.0"),
    ):
        source.write_text(requirement)
        result = subprocess.run(
            ["sh", "-c", command],
            cwd=tmp_path,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == exit_code, result.stdout + result.stderr
        assert explanation in result.stdout + result.stderr
        if exit_code == 0:
            assert explanation in result.stdout
        assert lock.read_bytes() == original
        assert not (root / "-").exists()


def test_relock_preserves_an_older_transitive_pin(tmp_path: Path) -> None:
    from metrics_book.python_packages_lock import compile_lock

    source = tmp_path / "pipelines/requirements.in"
    source.parent.mkdir()
    source.write_text("arrow==1.3.0\ntypes-python-dateutil==2.9.0.20240316\n")
    assert compile_lock(tmp_path, dry_run=False)["refusals"] == []
    source.write_text("arrow==1.3.0\n")
    unchanged_source = source.read_bytes()
    result = compile_lock(tmp_path, dry_run=False)
    assert result["refusals"] == []
    assert source.read_bytes() == unchanged_source
    assert (
        "types-python-dateutil==2.9.0.20240316 "
        in source.with_suffix(".lock").read_text()
    )


def test_compiled_lock_has_project_file_permissions(tmp_path: Path) -> None:
    import stat

    from metrics_book.python_packages_lock import compile_lock

    source = tmp_path / "pipelines/requirements.in"
    source.parent.mkdir()
    source.write_text("boltons==24.0.0\n")
    assert compile_lock(tmp_path, dry_run=False)["refusals"] == []
    assert stat.S_IMODE(source.with_suffix(".lock").stat().st_mode) == 0o644


def test_build_directory_secrets_manifest_returns_json(tmp_path: Path) -> None:
    import json
    import subprocess
    import sys

    root = testkit.project(tmp_path / "project", "manifest_probe")
    (root / "secrets.yml").unlink()
    (root / "secrets.yml").mkdir()
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), "build", "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    (finding,) = json.loads(result.stdout)["refusals"]
    assert finding["code"] == "project.input_type"
    assert finding["field"] == "secrets.yml"
    assert finding["value"] == "directory"
    assert finding["rule"] and finding["suggestion"]
