from pathlib import Path

import pytest
import testkit

from metrics_book.checks.python_packages import check_root

HASH = " --hash=sha256:" + "a" * 64


@pytest.mark.parametrize(
    "line,code",
    [
        ("boltons", "invalid_requirement"),
        ("boltons==24.0.0" + HASH + " \\", "invalid_requirement"),
        ("boltons>=24.0.0" + HASH, "invalid_requirement"),
        ("boltons==24.0.0", "hash_required"),
        ("boltons==24.0.0 --hash=sha256:bad", "invalid_requirement"),
        *[
            (option, "invalid_requirement")
            for option in (
                "--index-url https://example.invalid/simple",
                "--extra-index-url https://example.invalid/simple",
                "--find-links /wheels",
                "-e .",
                "-r other.txt",
                "-c other.txt",
                "--trusted-host example.invalid",
                "# a comment\n--index-url https://example.invalid/simple",
                "boltons==24.0.0 \\\n --index-url https://example.invalid/simple"
                + HASH,
                "boltons @ https://example.invalid/pkg.whl" + HASH,
                "https://example.invalid/pkg.whl" + HASH,
                "../package" + HASH,
                "boltons==../package" + HASH,
                "git+https://example.invalid/package.git" + HASH,
            )
        ],
        *[
            (name + "==0.0.1" + HASH, "core_version")
            for name in (
                "dlt",
                "DLT",
                "dbt_core",
                "DBT-Core",
                "dbt.core",
            )
        ],
    ],
)
def test_refusals(tmp_path: Path, line: str, code: str) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text(line + "\n")
    (finding,) = check_root(tmp_path)
    assert finding["code"] == f"python_packages.{code}"
    assert finding["field"] == "pipelines/requirements.lock"
    assert finding["line"] >= 1
    assert finding["value"] in line
    assert finding["value"] == ""
    assert finding["form"] == code
    assert finding["rule"]
    assert finding["suggestion"] == "mb python-packages-lock --json"


@pytest.mark.parametrize(
    "content",
    [
        b"boltons==24.0.0 --hash=sha256:" + b"a" * 64 + b" ; python_version > '3'\n",
        b"boltons==24.0.0 --hash=sha256:" + b"a" * 64 + b" # inline\n",
        b"boltons==24.0.0\t--hash=sha256:" + b"a" * 64 + b"\n",
        b"boltons==24.0.0 --hash=sha256:" + b"A" * 64 + b"\n",
        b"boltons==24.0.0 \\ \n    --hash=sha256:" + b"a" * 64 + b"\n",
        b"# coding: utf-7\n# +AAo---index-url https://example.invalid\n",
        b"# coding: latin-1\n# \x85--index-url https://example.invalid\n",
        b"# coding: unicode_escape\n# \\x0a--no-binary=:all:\n",
        b"# comment\\#\n--no-binary=:all:\n",
    ],
)
def test_strict_lock_grammar(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_bytes(content)
    findings = check_root(tmp_path)
    assert findings and all(
        finding["code"].startswith("python_packages.") for finding in findings
    )


@pytest.mark.parametrize("kind", ["symlink", "directory", "bad_byte"])
def test_unreadable_lock_is_a_redacted_refusal(tmp_path: Path, kind: str) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    if kind == "symlink":
        target = tmp_path / "private"
        target.write_text("do not disclose this target")
        path.symlink_to(target)
    elif kind == "directory":
        path.mkdir()
    else:
        path.write_bytes(b"\xff")
    findings = check_root(tmp_path)
    assert findings and findings[0]["code"] == "python_packages.unreadable"
    assert "do not disclose" not in str(findings)


def test_refusal_never_echoes_a_url_credential(tmp_path: Path) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text(
        "boltons @ https://user:invented-credential@example.invalid/pkg.whl\n"
    )
    findings = check_root(tmp_path)
    assert findings
    assert "invented-credential" not in str(findings)


@pytest.mark.parametrize("version", ["24.0.0+x.whl", "1.0+x.tar.gz", "1.0+private"])
def test_local_versions_are_refused(tmp_path: Path, version: str) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text(f"boltons=={version}{HASH}\n")
    (finding,) = check_root(tmp_path)
    assert finding["code"] == "python_packages.local_version"


@pytest.mark.parametrize(
    "line",
    [
        "user:invented-credential@host",
        "//user:invented-credential@host",
        "?token=invented-credential",
        "https:user:invented-credential@host",
        "boltons==24.0.0 \\\n user:invented-credential@host",
    ],
)
def test_refused_forms_never_echo_input(tmp_path: Path, line: str) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_text(line + "\n")
    (finding,) = check_root(tmp_path)
    assert finding["value"] == ""
    assert finding["form"] == "invalid_requirement"
    assert finding["line"] >= 1
    assert "invented-credential" not in str(finding)


@pytest.mark.parametrize(
    "data", [b"\xef\xbb\xbf# comment\n", b"# nul\x00\n", b"# cr\r"]
)
def test_non_text_lock_bytes_are_refused(tmp_path: Path, data: bytes) -> None:
    path = tmp_path / "pipelines/requirements.lock"
    path.parent.mkdir()
    path.write_bytes(data)
    assert check_root(tmp_path)


@pytest.mark.parametrize(
    "form",
    [
        "user:invented-credential@host",
        "//user:invented-credential@host",
        "?token=invented-credential",
        "https:user:invented-credential@host",
        "boltons==24.0.0 \\\n user:invented-credential@host",
    ],
)
def test_compiler_stderr_does_not_echo_credentials(tmp_path: Path, form: str) -> None:
    from metrics_book.python_packages_lock import compile_lock

    path = tmp_path / "pipelines/requirements.in"
    path.parent.mkdir()
    path.write_text(form + "\n")
    result = compile_lock(tmp_path, dry_run=False)
    assert result["refusals"][0]["code"] == "python_packages.compile_failed"
    assert "invented-credential" not in str(result)
    assert isinstance(result["refusals"][0]["value"], str)
    assert result["refusals"][0]["value"]


@pytest.mark.parametrize(
    "requirement",
    [
        "token=inventedcredzz123",
        "-r invented_settings.txt",
        "API_KEY=inventedcredzz123",
        "--index-url inventedcredzz123",
        "hg+ssh://inventedcredzz123/",
        "inventedcredzz123",
    ],
)
@pytest.mark.parametrize("json_output", [False, True])
def test_compiler_refusals_never_quote_input(
    tmp_path: Path, requirement: str, json_output: bool
) -> None:
    import subprocess
    import sys

    root = testkit.project(tmp_path / "project", "diagnostic_probe")
    (root / "pipelines/requirements.in").write_text(requirement + "\n")
    (root / "pipelines/invented_settings.txt").write_text(
        "some_token=inventedcredzz123\n"
    )
    result = subprocess.run(
        [
            str(Path(sys.executable).with_name("mb")),
            "python-packages-lock",
            *(["--json"] if json_output else []),
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "inventedcredzz123" not in result.stdout
    assert "inventedcredzz123" not in result.stderr
