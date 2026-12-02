import json
import re
import shutil
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import yaml
from anfra_check_support import MODEL, MODEL_FILE, VALID, write, write_root
from cli_support import resource_prefix

from metrics_book.anfra_check.check import Finding
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.dev.images import base_images

DIALECTS = ("bigquery", "snowflake")
EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce"
GOLDEN = "golden_queries/sales.yml"
QUERY = {
    "dataset": "sales",
    "aql": "explore { dimensions { fct_orders.country_code } }",
}


@pytest.mark.parametrize("dialect", DIALECTS)
def test_aml_function_in_compiled_golden_query_names_dataset(
    golden_query_failures: Callable[..., list[Finding]], tmp_path: Path, dialect: str
) -> None:

    model = MODEL.replace(
        "{{ #SOURCE.country_code }}", "strftime({{ #SOURCE.country_code }}, '%Y')"
    ).replace('\'"marts"."fct_orders"\'', "'marts.fct_orders'")
    root = write_root(tmp_path, {**VALID, MODEL_FILE: model})
    write(root / GOLDEN, yaml.safe_dump([QUERY]))

    (finding,) = golden_query_failures(root, dialect)

    assert finding.file == root / GOLDEN
    assert finding.refusal is not None
    assert finding.refusal.code == "dialect_function"
    assert finding.refusal.value == "STRFTIME"
    assert "sales" in finding.refusal.field


TEMPLATE = EXAMPLE.parents[1] / "templates/ecommerce/semantic/golden_queries"


def metrics_by_dataset() -> dict[str, set[str]]:
    datasets = {}
    for path in sorted((EXAMPLE / "semantic/datasets").rglob("*.dataset.aml")):
        text = path.read_text()
        name = re.search(r"^Dataset (\w+)", text, re.M)
        assert name
        datasets[name.group(1)] = set(re.findall(r"^\s*metric (\w+)", text, re.M))
    return datasets


def metric_references(
    query: dict[str, Any], datasets: dict[str, set[str]]
) -> set[tuple[str, str]]:
    known = datasets.get(query["dataset"], set())
    return {
        (query["dataset"], word)
        for word in re.findall(r"\w+", query["aql"])
        if word in known
    }


def covering_queries() -> list[dict[str, Any]]:
    # A query compiles only the metrics it names, so the dialect proof takes the
    # fewest golden queries that name every metric of every dataset: greedy, and
    # deterministic because the queries are read in file order.
    datasets = metrics_by_dataset()
    queries = [
        query
        for path in sorted(TEMPLATE.glob("*.yml"))
        for query in yaml.safe_load(path.read_text())
    ]
    covered: set[tuple[str, str]] = set()
    chosen = []
    while True:
        best = max(queries, key=lambda q: len(metric_references(q, datasets) - covered))
        gained = metric_references(best, datasets) - covered
        if not gained:
            return chosen
        covered |= gained
        chosen.append(best)


def test_chosen_queries_name_every_metric_of_every_dataset() -> None:
    datasets = metrics_by_dataset()
    named = {
        reference
        for query in covering_queries()
        for reference in metric_references(query, datasets)
    }
    every = {(name, metric) for name, metrics in datasets.items() for metric in metrics}
    assert every
    assert every - named == set()


@pytest.mark.parametrize("dialect", DIALECTS)
def test_example_compiles_its_queries_in_pinned_isolated_container(
    subprocess: ModuleType,
    dialect: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from metrics_book.anfra_check.dialect import golden_query_failures

    chosen = covering_queries()
    root = write_root(tmp_path, {})
    shutil.copytree(EXAMPLE / "semantic", root, dirs_exist_ok=True)
    for name in sorted({query["dataset"] for query in chosen}):
        write(
            root / f"golden_queries/{name}.yml",
            yaml.safe_dump([q for q in chosen if q["dataset"] == name]),
        )
    real_run = subprocess.run
    inspected = []
    datasets = []

    def spy(command: list[str], **options: Any) -> Any:
        answer = real_run(command, **options)
        if command[:2] == ["docker", "run"]:
            name = command[command.index("--name") + 1]
            inspected.extend(
                json.loads(
                    real_run(
                        ["docker", "inspect", name],
                        capture_output=True,
                        text=True,
                        check=True,
                    ).stdout
                )
            )
        if command[:2] == ["docker", "exec"] and "compile" in command:
            datasets.append(command[command.index("--dataset") + 1])
        return answer

    monkeypatch.setattr(subprocess, "run", spy)
    assert golden_query_failures(root, dialect) == []
    assert len(datasets) == len(chosen)
    (container,) = inspected
    assert container["Config"]["Image"] == base_images(EXAMPLE / "compose.yml")["anfra"]
    assert container["HostConfig"]["NetworkMode"] == "none"
    assert container["HostConfig"]["Memory"] == 1536 * 1024 * 1024
    assert container["HostConfig"]["NanoCpus"] == 2_000_000_000
    assert container["Name"].startswith(f"/{resource_prefix()}-anfra-check-")
    assert (
        real_run(
            ["docker", "ps", "-aq", "--filter", f"name=^{container['Name'][1:]}$"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        == ""
    )


def test_golden_file_triggers_check_with_dialect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_root(tmp_path)
    (tmp_path / "stack.yml").write_text((EXAMPLE / "stack.yml").read_text())
    path = root / GOLDEN
    write(path, yaml.safe_dump([QUERY]))
    monkeypatch.chdir(tmp_path)
    planned = [
        invocation
        for check in checks_for([path], all=False)
        for invocation in invocations(check, [path])
        if invocation.name == "anfra_validate"
    ]
    assert len(planned) == 1
    assert planned[0].argv[-4:] == ("--dialect", "duckdb", "--", str(path))


def test_cli_emits_structured_compile_refusal(
    main: Callable[..., int], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = write_root(tmp_path)
    write(root / GOLDEN, yaml.safe_dump([{**QUERY, "dataset": "missing"}]))
    assert main(["--dialect", DIALECTS[0], str(root / GOLDEN)]) == 1
    finding = json.loads(capsys.readouterr().out)
    assert finding["code"] == "dialect_golden_compile"
    assert "missing" in finding["field"]
    assert all(finding[key] for key in ("value", "rule", "suggestion"))


@pytest.mark.parametrize("dialect", [None, "duckdb", "postgres"])
def test_existing_dialects_keep_output(
    main: Callable[..., int],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    dialect: str | None,
) -> None:
    root = write_root(tmp_path)
    write(root / GOLDEN, yaml.safe_dump([{**QUERY, "dataset": "missing"}]))
    options = ["--dialect", dialect] if dialect else []
    assert main([*options, str(root / GOLDEN)]) == 0
    assert capsys.readouterr().out == ""
