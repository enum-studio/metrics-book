import json
from pathlib import Path
from types import ModuleType

from cli_support import Repository


def test_subprocess_executables_pass_the_pinned_rules(
    subprocess: ModuleType, repository: Repository, repo_root: Path
) -> None:
    paths = (
        "apps/cli/src/metrics_book/anfra_check/container.py",
        "apps/cli/tests/agent_evals/grader_support.py",
        "apps/web/scripts/check_ui_project.py",
        "apps/cli/tests/secrets/fake_infisical.py",
        "stack/runner/tests/warehouses/prune_views_security_test.py",
        "stack/runner/tests/jobs/prune_security_test.py",
    )
    for path in paths:
        repository.write(path, (repo_root / path).read_text())
    repository.commit("Check subprocess data flow")
    result = subprocess.run(
        ["uv", "run", "--project", str(repo_root), "mb", "check", "--all", "--json"],
        cwd=repository.root,
        capture_output=True,
        text=True,
        check=False,
        timeout=180,
    )
    report = json.loads(result.stdout)
    semgrep = next(check for check in report["checks"] if "semgrep" in check["name"])
    assert semgrep["passed"], json.dumps(semgrep, indent=2)
    assert result.returncode == 0, report
