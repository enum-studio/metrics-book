"""AML written to temp folders, and anfra run on them in its pinned image."""

import subprocess
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import yaml

CHECKOUT = Path(__file__).resolve().parents[4]
# anfra needs a data source named serve even to show a dataset; nothing connects.
DATA_SOURCES = (
    "data_sources:\n  serve:\n    type: duckdb\n"
    "    connection:\n      path: /nonexistent/serve.duckdb\n"
)
# anfra unpacks its sidecars into ~/.anfra and runs them from there.
SIDECARS = "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec"
# Every project ships this policy; without it a project root has a finding.
TEAM_ALERT_POLICY = (
    CHECKOUT / "apps/cli/src/metrics_book/assets/project/access/policies"
) / "team_alert.yaml"


def project_root(root: Path, stack: str = "") -> Path:
    """A project root: stack.yml and the policies every project ships."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "stack.yml").write_text(stack)
    policy = root / "access/policies/team_alert.yaml"
    policy.parent.mkdir(parents=True, exist_ok=True)
    policy.write_bytes(TEAM_ALERT_POLICY.read_bytes())
    return root


def write_files(root: Path, files: Mapping[str, str]) -> Path:
    """Each file (path to text) under root, which anfra's own user may read."""
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o755)
    for relative, text in files.items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)
    return root


def anfra_answer(repo: Path, container: str, *words: str) -> dict[str, Any]:
    """What `anfra <words>` answers in the repo, which must exit 0."""
    command = [
        "docker",
        "exec",
        "--workdir",
        str(repo.resolve()),
        container,
        "anfra",
        *words,
    ]
    run = subprocess.run(
        command, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=False
    )
    assert run.returncode == 0, run.stdout + run.stderr
    answer = yaml.safe_load(run.stdout)
    assert isinstance(answer, dict)
    return answer


def anfra_show(repo: Path, dataset: str, container: str) -> dict[str, Any]:
    return dict(anfra_answer(repo, container, "show", dataset)["object"])
