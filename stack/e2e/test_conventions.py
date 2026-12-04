import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from typing import Any

import httpx
from e2e_support import E2eStack, clean_copy, commit_project, local, run
from testkit.records import remove_customer_notes

FIXTURE = Path(__file__).with_name("fixtures") / "house_style"


def timed(label: str, clone: Path, flags: tuple[str, ...]) -> Any:
    start = time.monotonic()
    result = local(clone, "check", *flags)
    sys.stderr.write(f"DIAG {label} {time.monotonic() - start:.0f}s\n")
    return result


def get(client: httpx.Client, path: str, **params: str) -> dict[str, Any]:
    response = client.get(path, params=params, timeout=120)
    assert response.status_code == 200, response.text
    document: dict[str, Any] = response.json()
    return document


def test_house_style_published_catalog_reaches_consumers(
    stack: E2eStack, connector: tuple[httpx.Client, httpx.Client, str]
) -> None:
    # The previous record proof uses standard names for its dbt models.
    # Keep publishing the declared record type while testing Danish model names.
    remove_customer_notes(stack.root, models_only=True)
    commit_project(stack.root)
    base = run(["git", "rev-parse", "HEAD"], cwd=stack.root).strip()
    shutil.copytree(FIXTURE, stack.root, dirs_exist_ok=True)
    style = stack.root / "conventions.yml"
    style.write_text(
        style.read_text().replace("  money_endings: [_uden_moms]\n", "")
        + "  - metrics.money_endings\n"
    )
    assert local(stack.root, "conventions", "apply")["ok"]
    commit_project(stack.root)
    change = run(["git", "rev-parse", "HEAD"], cwd=stack.root).strip()
    # The checks read clones of this commit, so they run while the stack
    # refreshes and publishes it, and each still checks the change alone. The
    # clones are made first: a clone of a repository that is being committed to
    # can fail when a temporary object file vanishes mid-copy.
    with ExitStack() as clones, ThreadPoolExecutor(2) as pool:
        copies = [
            clones.enter_context(clean_copy(stack.root, base=base, head=change))
            for _ in range(2)
        ]
        t0 = time.monotonic()
        checks = [
            pool.submit(lambda c=c, f=f: timed("mb check" + "".join(f), c, f))
            for c, f in zip(copies, (("--dry-run",), ()), strict=True)
        ]
        stack.refresh()
        sys.stderr.write(f"DIAG refresh {time.monotonic() - t0:.0f}s\n")
        published = stack.run_job("chain", trigger="deploy")
        sys.stderr.write(f"DIAG chain {time.monotonic() - t0:.0f}s\n")
        observed = stack.settled()
        sys.stderr.write(f"DIAG settled {time.monotonic() - t0:.0f}s\n")
        planned, checked = [check.result() for check in checks]
        sys.stderr.write(f"DIAG all {time.monotonic() - t0:.0f}s\n")
    assert planned["ok"]
    assert checked["ok"]
    # The house style's own files were checked, not an empty diff.
    names = {check["name"] for check in checked["checks"]}
    assert {"conventions", "anfra_validate", "semantic_rules", "dbt_rules"} <= names
    assert published.status == "passed", published.error
    assert observed.served == published.id
    assert observed.catalog_sha == observed.head == observed.sha
    client = connector[1]
    dataset = get(client, "/api/v1/datasets/salg")
    assert dataset["from_template"] is False
    metric = get(client, "/api/v1/metrics/salg.antal_ordrer")
    assert metric["label"] == "Antal ordrer"
    assert "owner:data" in metric["tags"]
    assert metric["definition"] and metric["when_to_use"] and metric["formula"]
    response = client.post(
        "/api/v1/query",
        timeout=120,
        json={
            "dataset": "salg",
            "aql": "explore { measures { antal_ordrer } }",
        },
    )
    assert response.status_code == 200, response.text
    assert int(response.json()["result"]["records"][0][0]) == 1
    term = get(client, "/api/v1/terms/Årsomsætning")
    assert term["name"] == "aarsomsaetning" and term["label"] == "Årsomsætning"
    for query, identifier in (
        ("Antal ordrer", "metric:salg.antal_ordrer"),
        ("Årsomsætning", "term:aarsomsaetning"),
    ):
        found = get(client, "/api/v1/search", q=query)
        assert identifier in {anchor["id"] for anchor in found["anchors"]}
