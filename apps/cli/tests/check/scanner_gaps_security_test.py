from pathlib import Path

import pytest
from check_support import Scanner
from cli_support import Repository

from metrics_book.checks.changes import all_files
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.runner import Outcome, run_checks
from metrics_book.checks.tools import ToolUnavailableError


@pytest.mark.parametrize(
    "name,content",
    [
        ("requirements.txt", "requests==2.19.1\n"),
        (
            "package-lock.json",
            '{"name":"test","lockfileVersion":3,"packages":'
            '{"node_modules/lodash":{"version":"4.17.15",'
            '"resolved":"https://registry.npmjs.org/lodash/-/lodash-4.17.15.tgz"}}}',
        ),
        (
            "poetry.lock",
            '[[package]]\nname = "requests"\nversion = "2.19.1"\n'
            '[metadata]\nlock-version = "2.0"\npython-versions = "*"\n'
            'content-hash = ""\n',
        ),
    ],
)
def test_osv_scans_additional_tracked_lockfiles(
    scan: Scanner, repository: Repository, name: str, content: str
) -> None:
    source = "nested/" + name
    repository.write(source, content)
    repository.write(".gitignore", "nested/\n")
    repository.git("add", "--force", source)
    paths = all_files(repository.root)
    checks = [c for c in checks_for(paths, all=True) if c.name == "osv_scanner"]
    assert len(checks) == 1
    (invocation,) = invocations(checks[0], paths)
    result = scan(repository, invocation.argv)
    assert result.returncode == 1, result.stdout + result.stderr
    assert "GHSA-" in result.stdout and source in result.stdout


@pytest.mark.parametrize("directory", ["", "nested/"])
@pytest.mark.parametrize(
    "attributes", ["*.bin filter=lfs\n", "[attr]large filter=lfs\n"]
)
def test_gitleaks_refuses_tracked_lfs_filters(
    scan: Scanner, repository: Repository, directory: str, attributes: str
) -> None:
    source = directory + ".gitattributes"
    repository.write(source, attributes)
    repository.commit("Track an LFS filter")
    with pytest.raises(ToolUnavailableError, match="scanner_lfs_filter") as refused:
        scan(repository, ["gitleaks", "git", "."])
    assert source in str(refused.value) and "Remove" in str(refused.value)


@pytest.mark.parametrize("prefix", ["\0", "\u200b", "\u2060", "\u180e", "\x0b"])
@pytest.mark.parametrize("directory", ["nested", "[dockerfile scanner]"])
def test_trivy_parser_errors_cannot_pass(
    scan: Scanner, repository: Repository, prefix: str, directory: str
) -> None:
    source = directory + "/unsafe.tf"
    repository.write(
        source,
        prefix + 'resource "aws_s3_bucket" "unsafe" {\n  acl = "public-read"\n}\n',
    )
    repository.commit("Track malformed Terraform")
    paths = [Path(source)]
    check = next(c for c in checks_for(paths, all=True) if c.name == "trivy_config")
    (invocation,) = invocations(check, paths)
    scanned = scan(repository, invocation.argv)
    (result,) = run_checks(
        [invocation],
        lambda _argv, _root: Outcome(
            scanned.returncode, scanned.stdout, scanned.stderr
        ),
        repository.root,
    )
    assert not result.passed, scanned.stdout + scanned.stderr
    assert "trivy_parse_failed" in result.output_tail and source in result.output_tail
