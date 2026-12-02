import json
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from check_support import ContainerRunner, Scanner
from cli_support import Repository

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.tools import ToolUnavailableError, resolve


def trivy_json_output(result: subprocess.CompletedProcess[str]) -> str:
    assert result.stdout, f"Trivy exit {result.returncode}: {result.stderr}"
    return result.stdout


def plant_terraform(repository: Repository, form: str) -> tuple[str, str]:
    source = ".environments/prod/main.tf" if form == "folder" else "main.tf"
    token = "trivy:ignore:AVD-AWS-0092"
    acl = '  acl = "public-read"'
    comment = f"# {token}"
    if form == "colon-path":
        source, comment = "odd:path/main.tf", f"#{token}"
    if form == "reason":
        comment = f"# reason {token}"
    elif form == "em-space":
        comment = f"# reason \u2003{token}"
        repository.git("config", "color.grep", "always")
        repository.git("config", "grep.column", "true")
    elif form == "expiry":
        comment = "# " + "trivy:exp:2099-12-31:ignore:AVD-AWS-0092"
    if form == "trailing":
        acl += f" {comment}"
        comment = ""
    elif form == "slash":
        comment = f"// {token}"
    elif form == "block":
        comment = f"/* {token} */"
    source = f"{form}/{source}"
    clean = (
        'resource "aws_s3_bucket" "unsafe" {\n  bucket = "unsafe"\n'
        '  acl = "public-read"\n}\n'
    )
    planted = (
        f'{comment}\nresource "aws_s3_bucket" "unsafe" {{\n'
        f'  bucket = "unsafe"\n{acl}\n}}\n'
    )
    repository.write(source, clean)
    return source, planted


@pytest.mark.parametrize(
    "forms",
    [
        (
            "binary",
            "trailing",
            "slash",
            "block",
            "folder",
            "reason",
            "expiry",
            "colon-path",
        ),
        ("em-space",),
    ],
    ids=["combined", "em-space"],
)
def test_trivy_refuses_hidden_terraform_suppressions(
    run_container: ContainerRunner,
    scan: Scanner,
    repository: Repository,
    forms: tuple[str, ...],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LC_ALL", "C")
    sources = {form: plant_terraform(repository, form) for form in forms}
    arguments = ["trivy", "config", "--exit-code", "1", "--format", "json", "."]
    result = scan(repository, arguments)
    assert result.returncode == 1
    targets = {
        target["Target"]: {hit["ID"] for hit in target.get("Misconfigurations", [])}
        for target in json.loads(trivy_json_output(result))["Results"]
    }
    for source, _ in sources.values():
        assert "AWS-0092" in targets[source]
    unguarded = resolve(arguments, repository.root)
    for source, content in sources.values():
        repository.write(source, content)
    if "binary" in forms:
        repository.write(".gitattributes", "*.tf -diff\n")
    repository.commit("Plant Terraform suppressions")
    result = run_container(repository, unguarded)
    targets = {
        target["Target"]: {hit["ID"] for hit in target.get("Misconfigurations", [])}
        for target in json.loads(trivy_json_output(result))["Results"]
    }
    for form in set(forms) & {"slash", "reason", "expiry", "em-space", "colon-path"}:
        assert "AWS-0092" not in targets[sources[form][0]]
    with pytest.raises(ToolUnavailableError, match="AVD-AWS-0092") as failure:
        scan(repository, arguments)
    for source, _ in sources.values():
        assert source in str(failure.value)


def test_trivy_refuses_suppressions_in_git_binary_dockerfiles(
    scan: Scanner,
    repository: Repository,
) -> None:
    directive = "trivy:ignore:DS-0002"
    repository.write("Dockerfile", f"FROM scratch\n# {directive}\nUSER root\n")
    repository.write(".gitattributes", "Dockerfile -diff\n")
    repository.commit("Plant a binary attribute over a scanner suppression")
    with pytest.raises(ToolUnavailableError, match="DS-0002"):
        scan(repository, ["trivy", "config", "--exit-code", "1", "."])


def plant_project_suppression(
    repository: Repository, kind: str, monkeypatch: pytest.MonkeyPatch
) -> tuple[str, str, str, str | None, str]:
    scanner, source, finding = "gitleaks_tree", "token.txt", "github-pat"
    content = "ghp_" + uuid4().hex + "Ab3z\n"
    inline = None
    if kind.endswith("fingerprint"):
        repository.write(".gitleaksignore", "token.txt:github-pat:1\n")
        if "core-fingerprint" in kind:
            repository.write("stack/compose.yml", "services: {}\n")
            repository.write("apps/README.md", "A project can copy the core layout.\n")
        if kind.startswith("windows"):
            import metrics_book
            from metrics_book.dev import workspace

            monkeypatch.setattr(
                metrics_book,
                "__file__",
                str(
                    repository.root / ".venv/Lib/site-packages/metrics_book/__init__.py"
                ),
            )
            monkeypatch.setattr(workspace, "SOURCE_ROOTS", (repository.root,))
            assert not workspace.is_trusted_core(repository.root)
    elif kind == "gitleaks-inline":
        inline = "gitleaks:" + "allow"
        content = content.rstrip() + f" # {inline}\n"
    elif kind.startswith("history"):
        scanner, source = "gitleaks_history", f"node_modules/{kind}/token.txt"
        if kind == "history-binary":
            repository.write(".gitattributes", "node_modules/** -diff\n")
        if kind == "history-inline":
            source = "token.txt"
            content = content.rstrip() + " # gitleaks:" + "allow\n"
    elif kind.startswith("semgrep"):
        scanner, source, finding = (
            "semgrep_core_rules",
            f"apps/{kind}/unsafe.ts",
            "no-fetch-outside-guarded-fetcher",
        )
        content = 'fetch("https://example.com");'
        if "ignore" in kind:
            ignore = (
                f"apps/{kind}/.semgrepignore"
                if kind.endswith("nested")
                else ".semgrepignore"
            )
            repository.write(
                ignore, "unsafe.ts\n" if kind.endswith("nested") else "apps/\n"
            )
        else:
            content += " // nose" + "mgrep: " + finding
    elif kind.startswith("zizmor"):
        scanner, source, finding = (
            "zizmor",
            ".github/workflows/unsafe.yml",
            "unpinned-uses",
        )
        inline = "zizmor: ignore[unpinned-uses]"
        content = (
            "on: push\njobs:\n  unsafe:\n    runs-on: ubuntu-latest\n    steps:\n"
            "      - uses: actions/checkout@v4 # " + inline + "\n"
        )
        if kind == "zizmor-action":
            source = "actions/unsafe/action.yml"
            content = (
                "name: Unsafe\ndescription: Unsafe\nruns:\n  using: composite\n"
                "  steps:\n    - uses: actions/checkout@v4 # " + inline + "\n"
            )
    elif kind == "osv-option":
        scanner, source, finding = (
            "osv_scanner",
            "--config=x/uv.lock",
            "GHSA-9wx4-h78v-vm56",
        )
        content = (
            'version = 1\n[[package]]\nname = "requests"\nversion = "2.19.1"\n'
            'source = { registry = "https://pypi.org/simple" }\n'
        )
    repository.write(source, content)
    repository.commit("Plant a scanner suppression route")
    if kind in {"history-inline", "history-binary"}:
        (repository.root / source).unlink()
        repository.commit("Remove the suppressed file from the working tree")
    return scanner, source, finding, inline, content


@pytest.mark.parametrize(
    "kinds",
    [
        "fingerprint",
        "fake-core-fingerprint",
        "windows-core-fingerprint",
        "symlink",
        "gitleaks-inline",
        pytest.param(("history", "history-binary"), id="history"),
        "history-inline",
        pytest.param(
            ("semgrep-ignore", "semgrep-ignore-nested", "semgrep-inline"),
            id="semgrep",
        ),
        pytest.param(("zizmor-inline", "zizmor-action"), id="zizmor"),
        "osv-option",
    ],
)
def test_project_suppressions_cannot_hide_findings(
    run_container: ContainerRunner,
    scan: Scanner,
    repository: Repository,
    kinds: str | tuple[str, ...],
    monkeypatch: pytest.MonkeyPatch,
    local_semgrep_cache: None,
) -> None:
    sources: list[str] = []
    inline_contents: dict[str, str] = {}
    for kind in (kinds,) if isinstance(kinds, str) else kinds:
        scanner, source, finding, inline, content = plant_project_suppression(
            repository, kind, monkeypatch
        )
        sources.append(source)
        if inline:
            inline_contents[source] = content
            repository.write(source, content.replace(f" # {inline}", ""))
    paths = [Path(source) for source in sources]
    check = next(c for c in checks_for(paths, all=True) if c.name == scanner)
    (invocation,) = invocations(check, paths)
    arguments = list(invocation.argv)
    if scanner.startswith("gitleaks"):
        arguments[1:1] = ["--report-format", "json", "--report-path", "-"]
    if scanner.startswith("semgrep") and "--json" not in arguments:
        arguments += ["--json"]
    if scanner == "zizmor":
        arguments[1:1] = ["--format", "json"]
    if kind == "symlink":
        result = scan(repository, arguments)
        assert result.returncode == 1
        assert finding in result.stdout + result.stderr
        (repository.root / ".gitleaksignore").symlink_to(source)
        repository.commit("Plant a fingerprint-file symlink")
        with pytest.raises(ToolUnavailableError, match="symlink"):
            scan(repository, arguments)
        return
    if inline:
        result = scan(repository, arguments)
        assert result.returncode == (14 if scanner == "zizmor" else 1)
        assert finding in result.stdout + result.stderr
        for source in sources:
            assert source in result.stdout + result.stderr
        if scanner == "zizmor":
            for source in sources:
                assert any(
                    hit["ident"] == finding
                    and not hit["ignored"]
                    and source in json.dumps(hit)
                    for hit in json.loads(result.stdout)
                )
        for source, content in inline_contents.items():
            repository.write(source, content)
        with pytest.raises(ToolUnavailableError, match=inline.split(":")[0]) as failure:
            scan(repository, arguments)
        for source in sources:
            assert source in str(failure.value)
        return
    result = scan(repository, arguments)
    assert result.returncode == 1, result.stderr
    assert finding in result.stdout + result.stderr
    for source in sources:
        assert source in result.stdout + result.stderr
    if scanner.startswith("gitleaks"):
        findings = {(hit["File"], hit["RuleID"]) for hit in json.loads(result.stdout)}
        assert {(source, finding) for source in sources} <= findings
    if kind == "fingerprint":
        unguarded = resolve(arguments, repository.root)
        overlay = f"{repository.root}/.gitleaksignore:/src/.gitleaksignore:ro"
        # The scanner independently loads the source fingerprint file too.
        own = next(
            i
            for i, word in enumerate(unguarded)
            if word.endswith(":/src/.gitleaksignore:ro")
        )
        unguarded[own] = overlay
        assert run_container(repository, unguarded).returncode == 0
    if scanner.startswith("semgrep"):
        report = json.loads(result.stdout)
        assert report["errors"] == []
        for source in sources:
            assert any(
                hit["path"] == source
                and hit["check_id"].endswith(finding)
                and hit["extra"].get("is_ignored", False) is False
                for hit in report["results"]
            )
