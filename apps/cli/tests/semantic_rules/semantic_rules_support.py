"""AML written to temp folders, and anfra run on them in its pinned image."""

import subprocess
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import yaml
from cli_support import resource_prefix
from testkit import anfra

from metrics_book.dev.images import base_images

CHECKOUT = Path(__file__).resolve().parents[4]
# anfra needs a data source named serve even to show a dataset; nothing connects.
DATA_SOURCES = (
    "data_sources:\n  serve:\n    type: duckdb\n"
    "    connection:\n      path: /nonexistent/serve.duckdb\n"
)
# anfra unpacks its sidecars into ~/.anfra and runs them from there.
SIDECARS = "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec"
# What stack/compose.yml gives anfra: some hundred compiles pass 768 MB.
SERVER_MEMORY = "2048m"
# Every project ships this policy; without it a project root has a finding.
TEAM_ALERT_POLICY = (
    CHECKOUT / "apps/cli/src/metrics_book/assets/project/access/policies"
) / "team_alert.yaml"


def link(key: str, dataset: str = "sales", words: str | None = None) -> str:
    """The link to a metric, in the words a suggestion gives one without a short
    name: its label."""
    words = words or key.replace("_", " ").capitalize()
    return f"[{words}](/catalog/metrics/{dataset}/{key})"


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


@contextmanager
def anfra_client(repo: Path) -> Iterator[httpx.Client]:
    """A client of one running anfra that serves the repo. Asking it compiles
    in milliseconds; `anfra query compile` starts anfra anew each time, which
    took a test of some hundred shapes past half an hour on a Linux host."""
    image = base_images(CHECKOUT / "stack/compose.yml")["anfra"]
    name = f"{resource_prefix()}-semantic-{uuid4().hex[:8]}"
    with (
        anfra.server(image, repo, [], name, memory=SERVER_MEMORY) as url,
        httpx.Client(base_url=url, timeout=120, trust_env=False) as client,
    ):
        yield client


def compile_answer(client: httpx.Client, dataset: str, query: str) -> httpx.Response:
    """What the running anfra answers to an AQL compile."""
    return client.post(
        "/api/core.query.compile",
        json={"dataset": dataset, "query": query, "lang": "aql"},
    )


def compiled_sql(client: httpx.Client, dataset: str, query: str) -> str:
    """The SQL of a query that must compile."""
    answer = compile_answer(client, dataset, query)
    assert answer.status_code == 200, answer.text
    return str(answer.json()["sql"])
