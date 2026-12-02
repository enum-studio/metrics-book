import json
import os
import shutil
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import pytest
from check_support import remove_container
from cli_support import Repository, resource_prefix

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.tools import resolve


@pytest.mark.parametrize(
    ("scanner", "source", "content", "configuration", "suppression", "finding"),
    [
        (
            "gitleaks_tree",
            "token.txt",
            "ghp_" + uuid4().hex + "Ab3z\n",
            ".gitleaks.toml",
            '[extend]\nuseDefault = true\n[[allowlists]]\nregexes = [".*"]\n',
            "github-pat",
        ),
        (
            "osv_scanner",
            "nested/uv.lock",
            'version = 1\n[[package]]\nname = "requests"\nversion = "2.19.1"\n'
            'source = { registry = "https://pypi.org/simple" }\n',
            "nested/osv-scanner.toml",
            "[[PackageOverrides]]\nignore = true\n",
            "GHSA-9wx4-h78v-vm56",
        ),
        (
            "semgrep",
            "apps/unsafe.ts",
            'fetch("https://example.com");\n',
            ".semgrep/rules.yml",
            "rules: []\n",
            "no-fetch-outside-guarded-fetcher",
        ),
        (
            "zizmor",
            ".github/workflows/unsafe.yml",
            "on: push\njobs:\n  unsafe:\n    runs-on: ubuntu-latest\n    steps:\n"
            "      - uses: actions/checkout@v4\n",
            "zizmor.yml",
            'rules:\n  unpinned-uses:\n    ignore: ["unsafe.yml"]\n',
            "unpinned-uses",
        ),
    ],
    ids=["gitleaks", "osv", "semgrep", "zizmor"],
)
def test_scanner_ignores_native_binaries_and_project_suppression(
    subprocess: ModuleType,
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path_factory: pytest.TempPathFactory,
    scanner: str,
    source: str,
    content: str,
    configuration: str,
    suppression: str,
    finding: str,
) -> None:
    repository.write(source, content)
    repository.write(configuration, suppression)
    repository.commit("Plant a finding and an untrusted scanner configuration")
    check = next(
        check for check in checks_for([Path(source)], all=True) if check.name == scanner
    )
    (invocation,) = invocations(check, [Path(source)])
    binary = tmp_path_factory.mktemp("native") / invocation.argv[0]
    marker = binary.parent / "executed"
    binary.write_text(f'#!/bin/sh\ntouch "{marker}"\nexit 0\n')
    binary.chmod(0o755)
    monkeypatch.setenv("PATH", f"{binary.parent}:{os.environ['PATH']}")
    arguments = list(invocation.argv)
    if scanner == "gitleaks_tree":
        arguments.insert(1, "--verbose")
    if scanner == "zizmor":
        arguments[1:1] = ["--format", "json"]
    command = resolve(
        arguments,
        repository.root,
        which=shutil.which,
    )
    name = f"{resource_prefix()}-{scanner}-{uuid4().hex[:8]}"
    if command[0] == "docker":
        command[2:2] = ["--name", name]
    try:
        result = subprocess.run(
            command,
            cwd=repository.root,
            capture_output=True,
            text=True,
            timeout=180,
            check=False,
        )
    except BaseException:
        remove_container(name)
        raise
    assert not marker.exists()
    assert result.returncode != 0, result.stdout + result.stderr
    assert finding in result.stdout + result.stderr
    if scanner == "zizmor":
        assert finding in {
            hit["ident"] for hit in json.loads(result.stdout) if not hit["ignored"]
        }
