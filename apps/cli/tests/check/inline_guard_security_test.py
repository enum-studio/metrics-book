import subprocess
import sys

import pytest
from cli_support import Repository

from metrics_book.checks.tools import ToolUnavailableError, resolve


@pytest.mark.parametrize("locale_name", ["ISO8859-1", "C"])
@pytest.mark.parametrize(
    "content", ["# \u2003trivy:ignore:AVD-AWS-0092\n".encode(), b"\xff " + b"tfsec:x\n"]
)
def test_trivy_guard_decodes_utf8_independently_of_locale(
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    content: bytes,
    locale_name: str,
) -> None:
    (repository.root / "main.tf").write_bytes(content)
    repository.commit("Plant a suppression with non-ASCII bytes")
    locales = subprocess.check_output(["locale", "-a"], text=True).splitlines()
    locale = next((name for name in locales if name.endswith(locale_name)), "C")
    monkeypatch.setenv("LC_ALL", locale)
    monkeypatch.setenv("PYTHONUTF8", "0")
    monkeypatch.setenv("PYTHONCOERCECLOCALE", "0")
    monkeypatch.delenv("PYTHONIOENCODING", raising=False)
    child = subprocess.run(
        [
            sys.executable,
            "-c",
            "from pathlib import Path\n"
            "from metrics_book.checks.tools import resolve, ToolUnavailableError\n"
            "try: resolve(['trivy', 'config', '.'], Path.cwd())\n"
            "except ToolUnavailableError as error: print(error)\n",
        ],
        cwd=repository.root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert child.returncode == 0, child.stderr
    assert "scanner_inline_suppression" in child.stdout, (locale, child.stdout)


@pytest.mark.parametrize(
    ("binary", "source", "comment"),
    [
        ("trivy", "main.tf", 'acl = "public-read" # {}'),
        ("trivy", "main.tf", "// {}"),
        ("trivy", "main.tf", "/* {} */"),
        ("trivy", ".environments/prod/main.tf", "# {}"),
        ("trivy", "main.tf", "# reason {}"),
        ("trivy", "expiry.tf", "# {}"),
        ("zizmor", ".github/workflows/unsafe.yml", "# {}"),
        ("zizmor", "actions/unsafe/action.yml", "# {}"),
    ],
)
def test_tracked_inline_suppressions_are_refused_before_starting_a_container(
    repository: Repository, binary: str, source: str, comment: str
) -> None:
    directive = (
        "trivy:ignore:AVD-AWS-0092"
        if binary == "trivy"
        else "zizmor: ignore[unpinned-uses]"
    )
    if source == "expiry.tf":
        directive = "trivy:exp:2099-12-31:ignore:AVD-AWS-0092"
    repository.write(source, comment.format(directive) + "\n")
    repository.commit("Plant a forbidden inline suppression")
    arguments = [binary, "config", "."] if binary == "trivy" else [binary, "."]
    with pytest.raises(ToolUnavailableError, match="inline suppressions") as refused:
        resolve(arguments, repository.root)
    assert source in str(refused.value)


def test_a_project_fingerprint_symlink_cannot_redirect_a_mount(
    repository: Repository,
) -> None:
    (repository.root / ".gitleaksignore").symlink_to("README.md")
    repository.commit("Plant a fingerprint-file symlink")
    with pytest.raises(ToolUnavailableError, match="symlink"):
        resolve(["gitleaks", "dir", "."], repository.root)
