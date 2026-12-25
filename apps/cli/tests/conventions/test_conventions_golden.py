import json
from contextlib import redirect_stdout
from dataclasses import asdict
from importlib import import_module
from io import StringIO
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.dbt_rules.rules import catalog_failures, manifest_failures
from metrics_book.semantic_rules.__main__ import main, run_rules

CHECKOUT = Path(__file__).resolve().parents[4]
GOLDEN = Path(__file__).with_name("findings.json")


def capture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, object]:
    for area in ("dbt_rules", "semantic_rules"):
        monkeypatch.syspath_prepend(str(CHECKOUT / "apps/cli/tests" / area))
    monkeypatch.syspath_prepend(str(CHECKOUT / "apps/cli/tests"))
    layout = import_module("test_layout_rules")
    manifest_fixture = import_module("test_manifest_rules")
    semantic = import_module("semantic_rules.test_rules")
    terms = import_module("semantic_rules.test_semantic_terms")
    support = import_module("semantic_rules.semantic_rules_support")

    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text("")
    result: dict[str, object] = {}
    for label, files in (
        ("manifest", manifest_fixture.BROKEN),
        ("layout", layout.IN_PLACE | layout.MISPLACED),
    ):
        # Project YAML fixtures supply the manifest fields these rules consume.
        declarations: dict[str, Any] = {}
        tests: dict[str, Any] = {}
        for path, text in files.items():
            if path.endswith(".yml"):
                document = yaml.safe_load(text)
                for entry in document.get("models", []):
                    declarations[entry["name"]] = entry | {
                        "patch_path": "acme://" + path
                    }
                tests.update(
                    {
                        t["name"]: t
                        | {"package_name": "acme", "original_file_path": path}
                        for t in document.get("unit_tests", [])
                    }
                )
        nodes = {}
        for path in files:
            if not path.endswith(".sql"):
                continue
            name = Path(path).stem
            entry = declarations.get(name, {})
            config = entry.get("config", {})
            nodes[name] = dict(
                name=name,
                unique_id=name,
                resource_type="model",
                package_name="acme",
                original_file_path=path,
                patch_path=entry.get("patch_path"),
                alias=config.get("alias", name),
                tags=config.get("tags", []),
                contract=config.get("contract", {"enforced": False}),
                columns={
                    c["name"]: {"data_type": None} | c for c in entry.get("columns", [])
                },
            )
        manifest = {
            "metadata": {"project_name": "acme"},
            "nodes": nodes,
            "unit_tests": tests,
        }
        catalog = {
            "nodes": {
                key: {
                    "columns": {
                        name: {"name": name, "type": c["data_type"] or "varchar"}
                        for name, c in node["columns"].items()
                    }
                }
                for key, node in nodes.items()
            }
        }
        found = manifest_failures(manifest, Path(".")) + catalog_failures(
            manifest, catalog, Path(".")
        )
        result[label] = [
            {
                "text": str(f),
                "json": json.dumps(
                    {
                        k: v
                        for k, v in asdict(f).items()
                        if k != "rule_id" and (k, v) != ("refusal", None)
                    }
                ),
            }
            for f in found
        ]
    cases = [
        semantic.dataset(semantic.metric(**settings))
        for settings, _ in semantic.METRICS
    ]
    cases += [
        semantic.model(semantic.dimension(**settings))
        for settings, _ in semantic.DIMENSIONS
    ]
    cases += [terms.AML | {"../terms/cohort.md": text} for text, _ in terms.SHAPES]
    cases += [
        semantic.dataset(
            semantic.metric(
                name,
                tags=tuple(
                    tag for tag in semantic.COUNT if not tag.startswith("rollup:")
                ),
            )
        )
        for name in ("latest_number_of_orders", "opening_number_of_orders")
    ]
    for index, files in enumerate(cases):
        root = Path(str(index)) / "semantic"
        for path, text in files.items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
        support.project_root(root.parent)
        result[str(index)] = semantic_capture(root)
    result["ecommerce"] = semantic_capture(CHECKOUT / "examples/ecommerce/semantic")
    # Normalize only the checkout prefix; line numbers, text and JSON stay exact.
    normalized: dict[str, object] = json.loads(
        json.dumps(result).replace(str(CHECKOUT) + "/", "")
    )
    return normalized


def semantic_capture(root: Path) -> dict[str, object]:
    output = StringIO()
    with redirect_stdout(output):
        status = main([str(root)])
    return {
        "text": [str(p) for p in run_rules(root)],
        "json": output.getvalue(),
        "status": status,
    }


def test_default_findings_match_before_refactor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert capture(tmp_path, monkeypatch) == json.loads(GOLDEN.read_text())
