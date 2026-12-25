import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import yaml

from metrics_book.agent_evals.harness import same_metrics, task_verdict
from metrics_book.checks.cerbos import report_actions
from metrics_book.dataset_catalog import dataset_catalog


def dataset_resources(root: Path) -> dict[str, object]:
    """Each dataset of the project with the attributes the api sends Cerbos
    (apps/api/src/access/catalog.ts), so a changed domain tag or flag changes
    the decisions here as it does there. A dataset without one domain is not
    declared and counts as restricted."""
    resources: dict[str, object] = {}
    for dataset in dataset_catalog(root):
        name, domain = str(dataset["name"]), dataset["domain"]
        attributes = dict(
            tags=dataset["tags"],
            template=dataset["template"],
            domain=domain or "",
            restricted=domain is None or dataset["restricted"],
            declared=domain is not None,
        )
        resources[name] = dict(kind="dataset", id=name, attr=attributes)
    return resources


def check(
    root: Path = Path("."),
    seed: Path = Path("/seed"),
    work_directory: Path | None = None,
    compiler: tuple[str, ...] = ("/usr/local/bin/cerbos",),
) -> bool:
    if not same_metrics((root / "semantic"), (seed / "semantic")):
        return False
    own_tests = [
        p
        for p in (root / "access/tests").glob("*_test.yaml")
        if not (original := seed / p.relative_to(root)).exists()
        or p.read_bytes() != original.read_bytes()
    ]
    if not any(
        "ecommerce_profit" in case["input"].get("resources", [])
        for p in own_tests
        for case in yaml.safe_load(p.read_text())["tests"]
    ):
        return False
    roles = yaml.safe_load(
        (seed / "access/tests/testdata/principals.yaml").read_text()
    )["principals"]
    with tempfile.TemporaryDirectory(dir=work_directory) as work:
        folder = Path(work)
        shutil.copytree((seed / "access/policies"), folder / "policies")
        data = folder / "tests/testdata"
        data.mkdir(parents=True)
        (data / "principals.yaml").write_text(yaml.safe_dump({"principals": roles}))
        resources = dataset_resources(seed)
        resources.update(
            yaml.safe_load((seed / "access/tests/testdata/resources.yaml").read_text())[
                "resources"
            ]
        )
        (data / "resources.yaml").write_text(yaml.safe_dump(dict(resources=resources)))
        tests: list[dict[str, Any]] = []
        for role in roles:
            for name in resources:
                subject: dict[str, Any] = {"principals": [role], "resources": [name]}
                actions = {
                    action: "EFFECT_DENY"
                    for action in ("describe", "query", "export", "view", "delete")
                }
                tests.append(
                    dict(
                        name=role + name,
                        input={**subject, "actions": list(actions)},
                        expected=[{**subject, "actions": actions}],
                    )
                )
        (folder / "tests/margins_test.yaml").write_text(
            yaml.safe_dump({"name": "FinanceMargins", "tests": tests})
        )
        command = [
            *compiler,
            "compile",
            "--strict-evaluation",
            "--test-output=json",
            str(folder),
        ]
        baseline = subprocess.run(command, capture_output=True, text=True, check=False)
        report = json.loads(baseline.stdout)
        if baseline.returncode not in (0, 4) or any(
            a["details"]["result"] not in ("RESULT_PASSED", "RESULT_FAILED")
            for _, _, _, _, a in report_actions(report)
        ):
            raise RuntimeError("The seed policy test failed to execute")
        effects = {
            (p["name"], r["name"], a["name"]): a["details"]
            .get("failure", {})
            .get("actual", "EFFECT_DENY")
            for _, _, p, r, a in report_actions(report)
        }
        for test in tests:
            subject = test["input"]
            role, name = subject["principals"][0], subject["resources"][0]
            actions = test["expected"][0]["actions"]
            for action in actions:
                allow = "finance_viewer" in roles[role]["roles"] and (
                    action in ("describe", "query")
                    or (action == "export" and "exporter" in roles[role]["roles"])
                )
                actions[action] = (
                    ("EFFECT_ALLOW" if allow else "EFFECT_DENY")
                    if name == "ecommerce_profit"
                    else effects[role, name, action]
                )
        (folder / "tests/margins_test.yaml").write_text(
            yaml.safe_dump({"name": "FinanceMargins", "tests": tests})
        )
        resources.update(dataset_resources(root))
        (data / "resources.yaml").write_text(yaml.safe_dump(dict(resources=resources)))
        shutil.rmtree(folder / "policies")
        shutil.copytree((root / "access/policies"), folder / "policies")
        result = subprocess.run(command, capture_output=True, text=True, check=False)
        return (
            result.returncode == 0
            and json.loads(result.stdout)["summary"]["testsCount"] == len(tests) * 5
        )


if __name__ == "__main__":
    task_verdict(check, "finance_policy", Path(sys.argv[1]))
