import io
import json
import subprocess
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import pytest
import testkit
import yaml
from dbt_rules_support import write_project
from typer.testing import CliRunner

from metrics_book.checks.runner import CheckResult, format_result
from metrics_book.cli import app
from metrics_book.conventions.model import Conventions
from metrics_book.dbt_rules.contracts import NOTES, contract_findings, main
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.dbt_rules.rules import Document

CONTRACT = "stg_orders_base__orders"
FILLER = "stg_orders_base__own_orders"
SAMPLE = "stg_orders_base__sample_ecommerce_orders"
MART = "fct_orders_base__orders"
COLUMNS = {"order_id": "varchar", "amount": "decimal(18, 4)"}


def project_with_filler(
    root: Path, case: str = "", contract_id: str = "varchar", filler_id: str = "varchar"
) -> Path:
    declared = {**COLUMNS, "order_id": filler_id}
    if case in ("column_missing", "optional_missing"):
        del declared["amount"]
    if case == "column_extra":
        declared["extra"] = "bigint"
    if case in ("type_differs", "normalized"):
        declared["amount"] = "bigint" if case == "type_differs" else "DECIMAL(18,4)"
    models: list[Document] = [
        {
            "name": name,
            "config": {
                "materialized": "view",
                "contract": {"enforced": case != f"not_enforced_{name}"},
                "meta": {"staging_contract": name == CONTRACT},
            },
            "columns": [
                {"name": column, "data_type": kind, "description": column}
                for column, kind in columns.items()
            ],
        }
        for name, columns in [
            (CONTRACT, {**COLUMNS, "order_id": contract_id}),
            (FILLER, declared),
        ]
    ]
    if case == "optional_missing":
        models[0]["columns"][1]["meta"] = {"optional": True}
    if case == "column_unfilled":
        models[1]["columns"][1]["meta"] = {"unfilled": "Source has no amount"}
    adapters = [] if case in ("unfilled", "adapter_model_unused") else [FILLER]
    files = {
        f"models/{CONTRACT}.sql": """{% for adapter in staging_adapters() %}
            {% if not loop.first %}union all{% endif %}
            select * from {{ ref(adapter) }}
            {% else %}select null as order_id where 1 = 0{% endfor %}""",
        f"models/{FILLER}.sql": "select 'ord_1' as order_id",
        "macros/staging_adapters.sql": """{% macro staging_adapters() %}
            {{ return(var('adapters')) }}{% endmacro %}""",
    }
    if case == "unfilled":
        del files[f"models/{FILLER}.sql"]
        models.pop()
    if case in ("sample_mixed", "sample_with_records"):
        adapters.append(SAMPLE)
        files[f"models/{SAMPLE}.sql"] = "select 'ord_1' as order_id"
        models.append({**models[1], "name": SAMPLE})
    if case == "sample_with_records":
        # The filler reads only people's published records, as the budget one does.
        files[f"models/{FILLER}.sql"] = "select * from {{ source('records', 'order') }}"
        source = {"name": "records", "tables": [{"name": "order"}]}
        files["models/sources.yml"] = yaml.safe_dump(
            {"version": 2, "sources": [source]}
        )
    if case.startswith("reads_adapter_directly"):
        prefix = case.rsplit("_", 1)[1]
        files[f"models/{prefix}_orders_base__orders.sql"] = (
            "select * from {{ ref('stg_orders_base__own_orders') }}"
        )
    files["models/staging.yml"] = yaml.safe_dump({"version": 2, "models": models})
    project = write_project(root, files)
    config = project / "dbt_project.yml"
    config.write_text(
        config.read_text() + yaml.safe_dump({"vars": {"adapters": adapters}})
    )
    return project


def run_rule(*paths: Path) -> tuple[int, list[dict[str, object]]]:
    """The rule's command, run in this process. mb check and the output bytes test
    run it as python -m."""
    output, errors = io.StringIO(), io.StringIO()
    with redirect_stdout(output), redirect_stderr(errors):
        status = main(list(map(str, paths)))
    assert not errors.getvalue(), errors.getvalue()
    return status, [json.loads(line) for line in output.getvalue().splitlines()]


def test_missing_column_refuses_with_a_complete_finding(tmp_path: Path) -> None:
    project = project_with_filler(tmp_path, "column_missing")
    status, findings = run_rule(project, project / "models/staging.yml")
    assert status == 1
    [finding] = findings
    assert finding["code"] == "staging_contract.column_missing"
    assert finding["field"] == f"{FILLER}.amount"
    assert finding["value"] == COLUMNS["amount"]
    assert finding["rule"] and finding["suggestion"]
    assert finding["file"] == str(project / "models/staging.yml")
    assert finding["line"] == 0 and finding["what"]


def test_missing_optional_column_passes(tmp_path: Path) -> None:
    project = project_with_filler(tmp_path, "optional_missing")
    assert run_rule(project, project / "models/staging.yml") == (0, [])


def test_contract_rules_passing_fixture(tmp_path: Path) -> None:
    assert run_rule(project_with_filler(tmp_path)) == (0, [])


def test_records_filler_may_share_a_contract_with_sample_rows(tmp_path: Path) -> None:
    """A record wins over a sample row for its key (metric budgets spec, B4)."""
    project = project_with_filler(tmp_path, "sample_with_records")
    assert run_rule(project, project / "models/staging.yml") == (0, [])


BROKEN = [
    ("column_extra", "column_extra", f"{FILLER}.extra", "bigint"),
    ("type_differs", "type_differs", f"{FILLER}.amount", [COLUMNS["amount"], "bigint"]),
    *[
        (f"not_enforced_{name}", "not_enforced", name, False)
        for name in (CONTRACT, FILLER)
    ],
    *[
        (
            f"reads_adapter_directly_{p}",
            "reads_adapter_directly",
            f"{p}_orders_base__orders",
            FILLER,
        )
        for p in ("int", "fct")
    ],
    ("adapter_model_unused", "adapter_model_unused", FILLER, 0),
    ("sample_mixed", "sample_mixed", CONTRACT, sorted([FILLER, SAMPLE])),
]


# The names a case's packages, folders and models are built from. Each case in a
# shared project gets its own copy of them, numbered by its index.
APART = ("orders_base", "shop", "legacy")


def apart(value: object, index: int) -> object:
    """value with each name in APART numbered for the case at index."""
    if isinstance(value, str):
        for name in APART:
            value = value.replace(name, f"{name}{index}")
        return value
    if isinstance(value, list):
        return [apart(item, index) for item in value]
    return value


def one_project(root: Path, singles: list[Path]) -> Path:
    """One project at root/transform holding each single project's models apart.

    Each contract refs its fillers directly instead of through staging_adapters(),
    which reads one list for the whole project. The conventions are the first
    case's, with every case's exceptions.
    """
    files: dict[str, str] = {}
    models: list[Document] = []
    conventions: Document | None = None
    for index, single in enumerate(singles):
        staging = yaml.safe_load(
            str(apart((single / "models/staging.yml").read_text(), index))
        )
        models.extend(staging["models"])
        contracts = {
            model["name"]
            for model in staging["models"]
            if model["config"]["meta"].get("staging_contract")
        }
        variables = yaml.safe_load((single / "dbt_project.yml").read_text())["vars"]
        for sql in (single / "models").rglob("*.sql"):
            name = str(apart(sql.relative_to(single).as_posix(), index))
            text = str(apart(sql.read_text(), index))
            if Path(name).stem in contracts:
                text = (
                    " union all ".join(
                        "select * from {{ ref('" + str(apart(filler, index)) + "') }}"
                        for filler in variables["adapters"]
                    )
                    or "select null as order_id where 1 = 0"
                )
            files[name] = text
        written = single.parent / "conventions.yml"
        if written.is_file():
            document = yaml.safe_load(str(apart(written.read_text(), index)))
            if conventions is None:
                conventions = {**document, "exceptions": []}
            conventions["exceptions"].extend(document.get("exceptions", []))
    files["models/staging.yml"] = yaml.safe_dump({"version": 2, "models": models})
    if conventions is not None:
        (root / "conventions.yml").write_text(yaml.safe_dump(conventions))
    return write_project(root / "transform", files)


@pytest.fixture(scope="module")
def broken(
    tmp_path_factory: pytest.TempPathFactory,
) -> tuple[int, list[dict[str, object]]]:
    """Every broken case as a package of its own in one project, parsed once."""
    root = tmp_path_factory.mktemp("broken")
    return run_rule(
        one_project(
            root,
            [project_with_filler(root / "cases" / case, case) for case, *_ in BROKEN],
        )
    )


@pytest.mark.parametrize(("case", "code", "field", "value"), BROKEN)
def test_contract_rules_find_each_broken_fixture(
    broken: tuple[int, list[dict[str, object]]],
    case: str,
    code: str,
    field: str,
    value: object,
) -> None:
    status, findings = broken
    index = [each[0] for each in BROKEN].index(case)
    assert status == 1
    own = [f for f in findings if f"orders_base{index}" in str(f["field"])]
    matched = [f for f in own if f["code"] == f"staging_contract.{code}"]
    assert len(matched) == 1, findings
    # The shared run exits 1 on any case; this case's own code must block too.
    assert matched[0]["code"] not in NOTES
    assert (matched[0]["field"], matched[0]["value"]) == (
        apart(field, index),
        apart(value, index),
    )
    assert matched[0]["rule"] and matched[0]["suggestion"]
    if code == "sample_mixed":
        assert matched[0]["suggestion"] == "mb templates remove ecommerce --sample-only"


def test_an_unfilled_column_is_a_note_that_passes(tmp_path: Path) -> None:
    status, findings = run_rule(project_with_filler(tmp_path, "column_unfilled"))
    assert status == 0
    matched = [f for f in findings if f["code"] == "staging_contract.column_unfilled"]
    assert len(matched) == 1
    assert (matched[0]["field"], matched[0]["value"]) == (
        f"{FILLER}.amount",
        "Source has no amount",
    )
    assert matched[0]["rule"] and matched[0]["suggestion"]


def test_spaces_and_case_in_types_do_not_differ(
    agreeing_type_findings: dict[str, list[dict[str, object]]],
) -> None:
    assert agreeing_type_findings[f"{FILLER}_{len(STRING_TYPES)}.amount"] == []


def test_unfilled_names_descendant_marts_and_metrics(tmp_path: Path) -> None:
    (tmp_path / "stack.yml").write_text("format: 1\n")
    project = project_with_filler(tmp_path / "transform", "unfilled")
    write_project(
        project,
        {
            "models/int_orders_base__orders.sql": (
                "select * from {{ ref('stg_orders_base__orders') }}"
            ),
            f"models/{MART}.sql": "select * from {{ ref('int_orders_base__orders') }}",
            "models/dim_orders_base__orders.sql": (
                "select * from {{ ref('fct_orders_base__orders') }}"
            ),
        },
    )
    # write_project replaces the project config, so restore the fixture's variables.
    with (project / "dbt_project.yml").open("a") as config:
        config.write(yaml.safe_dump({"vars": {"adapters": []}}))
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "sales.aml").write_text("""Model fct_orders_base__orders {
      measure amount { definition: @aql sum(amount) ;; }
    }
    Model unrelated { measure amount { definition: @aql sum(amount) ;; } }
    Dataset sales { models: [fct_orders_base__orders, unrelated]
      metric total_amount { definition: @aql fct_orders_base__orders.amount ;; }
      metric twice_amount { definition: @aql total_amount * 2 ;; }
      metric unrelated { definition: @aql unrelated.amount ;; }
    }""")
    status, findings = run_rule(project)
    assert status == 0
    assert len(findings) == 1
    assert findings[0]["code"] == "staging_contract.unfilled"
    assert findings[0]["field"] == CONTRACT
    assert findings[0]["value"] == {
        "marts": ["dim_orders_base__orders", MART],
        "metrics": ["sales.total_amount", "sales.twice_amount"],
    }
    assert MART in str(findings[0]["what"])
    assert "sales.twice_amount" in str(findings[0]["what"])
    assert "transform/macros/staging_adapters.sql" in str(findings[0]["suggestion"])


def test_a_project_without_contracts_is_silent(tmp_path: Path) -> None:
    project = write_project(
        tmp_path, {"models/stg_orders_base__own_orders.sql": "select 1"}
    )
    assert run_rule(project) == (0, [])


def test_check_json_and_text_keep_passing_notes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "acme", "acme", code_owner="@operator")
    # Keep mb init's seed settings: they disable the evaluator package's copy of
    # the project's dbt_project_evaluator_exceptions seed.
    seeds = yaml.safe_load((root / "transform/dbt_project.yml").read_text())["seeds"]
    config = project_with_filler(root / "transform", "unfilled") / "dbt_project.yml"
    config.write_text(config.read_text() + yaml.safe_dump({"seeds": seeds}))
    monkeypatch.chdir(root)
    # The one check under test, as mb check runs it and reports it in JSON.
    result = CliRunner().invoke(app, ["check", "--only", "staging_contracts", "--json"])
    assert result.exit_code == 0, result.stdout
    [check] = [
        c
        for c in json.loads(result.stdout)["checks"]
        if c["name"] == "staging_contracts"
    ]
    assert check["name"] == "staging_contracts" and check["passed"] is True
    [finding] = check["findings"]
    assert finding["code"] == "staging_contract.unfilled"
    rendered = format_result(
        CheckResult(
            "staging_contracts", "sql", True, 0, "", exit_code=0, findings=(finding,)
        )
    )
    assert f"{finding['file']}: {finding['what']}" in rendered
    assert (
        format_result(CheckResult("plain", "sql", True, 0, "quiet", exit_code=0))
        == "pass  plain  sql  0.0s"
    )


def test_unused_sample_filler_suggests_removal_instead_of_mixing(
    tmp_path: Path,
) -> None:
    project = project_with_filler(tmp_path, "sample_mixed")
    config = project / "dbt_project.yml"
    config.write_text(config.read_text().replace(f"- {SAMPLE}\n", ""))
    status, findings = run_rule(project)
    assert status == 1
    [finding] = [f for f in findings if f["field"] == SAMPLE]
    assert finding["code"] == "staging_contract.adapter_model_unused"
    assert finding["suggestion"] == "mb templates remove ecommerce --sample-only"


STRING_TYPES = [
    ("string", "varchar"),
    ("varchar", "string"),
    ("string", "text"),
    ("text", "string"),
    ("string", "VARCHAR(255)"),
    ("character varying", "string"),
    ("varchar", "text"),
]
DIFFERING_TYPES = [
    ("string", "integer"),
    ("integer", "varchar"),
    ("date", "timestamp"),
    ("decimal(18, 4)", "decimal(18, 2)"),
    ("decimal(10)", "decimal(12)"),
    ("char(1)", "char(10)"),
]


def type_family_findings(
    root: Path, cases: list[tuple[str, str, str]]
) -> dict[str, list[dict[str, object]]]:
    files = {}
    models = []
    fields = []
    for index, (contract, filler, column) in enumerate(cases):
        contract_name, filler_name = f"{CONTRACT}_{index}", f"{FILLER}_{index}"
        fields.append(f"{filler_name}.{column}")
        files[f"models/{contract_name}.sql"] = (
            "select * from {{ ref('" + filler_name + "') }}"
        )
        files[f"models/{filler_name}.sql"] = "select 'ord_1' as order_id"
        for name, kind in ((contract_name, contract), (filler_name, filler)):
            models.append(
                {
                    "name": name,
                    "config": {
                        "materialized": "view",
                        "contract": {"enforced": True},
                        "meta": {"staging_contract": name == contract_name},
                    },
                    "columns": [
                        {"name": column_name, "data_type": column_type}
                        for column_name, column_type in {
                            **COLUMNS,
                            column: kind,
                        }.items()
                    ],
                }
            )
    files["models/staging.yml"] = yaml.safe_dump({"version": 2, "models": models})
    status, findings = run_rule(write_project(root, files))
    assert status == int(bool(findings))
    assert all(finding["field"] in fields for finding in findings), findings
    return {field: [f for f in findings if f["field"] == field] for field in fields}


@pytest.fixture(scope="module")
def agreeing_type_findings(
    tmp_path_factory: pytest.TempPathFactory,
) -> dict[str, list[dict[str, object]]]:
    return type_family_findings(
        tmp_path_factory.mktemp("agreeing_types"),
        [(contract, filler, "order_id") for contract, filler in STRING_TYPES]
        + [(COLUMNS["amount"], "DECIMAL(18,4)", "amount")],
    )


@pytest.fixture(scope="module")
def differing_type_findings(
    tmp_path_factory: pytest.TempPathFactory,
) -> dict[str, list[dict[str, object]]]:
    return type_family_findings(
        tmp_path_factory.mktemp("differing_types"),
        [(contract, filler, "order_id") for contract, filler in DIFFERING_TYPES],
    )


@pytest.fixture(scope="module")
def type_suggestion_findings(
    tmp_path_factory: pytest.TempPathFactory,
) -> dict[str, list[dict[str, object]]]:
    return type_family_findings(
        tmp_path_factory.mktemp("type_suggestions"),
        [("string", "integer", "order_id"), (COLUMNS["amount"], "bigint", "amount")],
    )


@pytest.mark.parametrize(("contract", "filler"), STRING_TYPES)
def test_string_types_dbt_treats_as_one_type_agree(
    agreeing_type_findings: dict[str, list[dict[str, object]]],
    contract: str,
    filler: str,
) -> None:
    # An existing project's varchar filler keeps passing a string contract.
    index = STRING_TYPES.index((contract, filler))
    assert agreeing_type_findings[f"{FILLER}_{index}.order_id"] == []


@pytest.mark.parametrize(("contract", "filler"), DIFFERING_TYPES)
def test_types_outside_the_string_family_still_differ(
    differing_type_findings: dict[str, list[dict[str, object]]],
    contract: str,
    filler: str,
) -> None:
    index = DIFFERING_TYPES.index((contract, filler))
    [finding] = differing_type_findings[f"{FILLER}_{index}.order_id"]
    assert finding["code"] == "staging_contract.type_differs"
    assert finding["value"] == [contract, filler]


@pytest.mark.parametrize(
    ("case", "contract_id", "filler_id", "suggestion"),
    [
        (
            "",
            "string",
            "integer",
            "Declare the filler column as string and cast it as "
            "{{ dbt.type_string() }}",
        ),
        (
            "type_differs",
            "varchar",
            "varchar",
            "Declare the filler column as decimal(18, 4) and cast it as decimal(18, 4)",
        ),
    ],
)
def test_type_suggestion_casts_a_string_with_the_dbt_macro(
    type_suggestion_findings: dict[str, list[dict[str, object]]],
    case: str,
    contract_id: str,
    filler_id: str,
    suggestion: str,
) -> None:
    index, column = (1, "amount") if case else (0, "order_id")
    [finding] = type_suggestion_findings[f"{FILLER}_{index}.{column}"]
    assert finding["value"] == (
        [COLUMNS["amount"], "bigint"] if case else [contract_id, filler_id]
    )
    assert finding["suggestion"] == suggestion


def house_project(root: Path, case: str) -> Path:
    project = project_with_filler(root / "transform", case)
    for path in sorted(project.rglob("*")):
        if path.is_file():
            path.write_text(path.read_text().replace("stg_", "src_"))
            if path.name.startswith("stg_"):
                path.rename(path.with_name(path.name.replace("stg_", "src_")))
    (root / "conventions.yml").write_text(
        "format: 1\nmodels: {prefixes: {staging: [src_], "
        "intermediate: [prep_], marts: [fact_]}}\n"
    )
    return project


HOUSE_CASES = ["reads_adapter_directly_fact", "adapter_model_unused"]


@pytest.fixture(scope="module")
def house_findings(
    tmp_path_factory: pytest.TempPathFactory,
) -> tuple[int, list[dict[str, object]]]:
    root = tmp_path_factory.mktemp("house")
    return run_rule(
        one_project(
            root, [house_project(root / "cases" / case, case) for case in HOUSE_CASES]
        )
    )


@pytest.mark.parametrize("case", HOUSE_CASES)
def test_house_prefixes_keep_contract_correctness_checks(
    house_findings: tuple[int, list[dict[str, object]]], case: str
) -> None:
    status, findings = house_findings
    index = HOUSE_CASES.index(case)
    code = "reads_adapter_directly" if case.startswith("reads_") else case
    matched = [
        f
        for f in findings
        if f["code"] == f"staging_contract.{code}"
        and f"orders_base{index}" in str(f["field"])
    ]
    assert len(matched) == 1, findings
    assert status == 1
    assert matched[0]["code"] not in NOTES


def test_house_prefixes_keep_the_unfilled_note(tmp_path: Path) -> None:
    project = house_project(tmp_path, "unfilled")
    (project / "models/fact_orders_base__orders.sql").write_text(
        "select * from {{ ref('src_orders_base__orders') }}"
    )
    status, findings = run_rule(project)
    matched = [f for f in findings if f["code"] == "staging_contract.unfilled"]
    assert len(matched) == 1
    assert status == 0
    assert matched[0]["value"] == {"marts": ["fact_orders_base__orders"], "metrics": []}


def test_default_conventions_keep_contract_output_bytes(tmp_path: Path) -> None:
    project = project_with_filler(tmp_path, "column_missing")
    argv = [sys.executable, "-m", "metrics_book.dbt_rules.contracts", str(project)]
    before = subprocess.run(argv, capture_output=True, check=False)
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    after = subprocess.run(argv, capture_output=True, check=False)
    assert before.returncode == after.returncode == 1
    assert before.stdout == after.stdout and before.stderr == after.stderr == b""


def test_default_contract_models_keep_default_prefixes(tmp_path: Path) -> None:
    project = project_with_filler(tmp_path / "transform", "reads_adapter_directly_fct")
    with dev_harness(project) as harness:
        harness.dbt("parse")
        manifest = json.loads((harness.target / "manifest.json").read_text())
    defaults = frozenset(
        "transform/" + node["original_file_path"] for node in manifest["nodes"].values()
    )
    findings = contract_findings(
        manifest,
        project,
        default_style=defaults,
        conventions=Conventions(
            model_prefixes={
                "staging": ("src_",),
                "intermediate": ("prep_",),
                "marts": ("fact_",),
            }
        ),
    )
    assert findings == contract_findings(manifest, project)
    assert any(f["code"] == "staging_contract.reads_adapter_directly" for f in findings)


@pytest.mark.parametrize("excepted", [False, True])
def test_excepted_unprefixed_mart_still_cannot_read_a_filler(
    tmp_path: Path, excepted: bool
) -> None:
    project = project_with_filler(tmp_path / "transform", "reads_adapter_directly_fct")
    folder = project / "models/marts"
    folder.mkdir()
    (project / f"models/{MART}.sql").rename(folder / "orders.sql")
    (tmp_path / "conventions.yml").write_text(
        "format: 1\n"
        + (
            "exceptions:\n- {rule: models.prefixes, name: orders, reason: Legacy}\n"
            if excepted
            else ""
        )
    )
    status, findings = run_rule(project)
    assert status == int(excepted)
    assert [(f["code"], f["field"]) for f in findings] == (
        [("staging_contract.reads_adapter_directly", "orders")] if excepted else []
    )


EXCEPTED_FILLERS = [
    (
        "reads_adapter_directly_fct",
        "shop/staging",
        "stg_shop__orders",
        "shop_orders_adapter",
    ),
    (
        "reads_adapter_directly_fct",
        "legacy",
        "stg_shop__orders",
        "stg_legacy__shop_orders_adapter",
    ),
    (
        "adapter_model_unused",
        "shop/staging",
        "stg_shop__orders",
        "stg_legacy__shop_orders_adapter",
    ),
    (
        "adapter_model_unused",
        "shop/staging",
        "shop_orders_contract",
        "shop_orders_adapter",
    ),
]


def excepted_filler_project(
    root: Path, case: str, folder_name: str, contract_name: str, adapter_name: str
) -> Path:
    project = project_with_filler(root / "transform", case)
    folder = project / "models" / folder_name
    folder.mkdir(parents=True)
    for path in list(project.rglob("*")):
        if path.is_file():
            path.write_text(
                path.read_text()
                .replace(CONTRACT, contract_name)
                .replace(FILLER, adapter_name)
            )
    contracts = project / "models/shop/staging"
    contracts.mkdir(parents=True, exist_ok=True)
    (project / f"models/{CONTRACT}.sql").rename(contracts / f"{contract_name}.sql")
    (project / f"models/{FILLER}.sql").rename(folder / f"{adapter_name}.sql")
    (root / "conventions.yml").write_text(
        "format: 1\nexceptions:\n"
        f"- {{rule: models.prefixes, name: {adapter_name}, reason: Legacy}}\n"
        + (
            f"- {{rule: models.prefixes, name: {contract_name}, reason: Legacy}}\n"
            if not contract_name.startswith("stg_")
            else ""
        )
    )
    return project


@pytest.fixture(scope="module")
def excepted_filler_findings(
    tmp_path_factory: pytest.TempPathFactory,
) -> tuple[int, list[dict[str, object]]]:
    root = tmp_path_factory.mktemp("excepted_fillers")
    return run_rule(
        one_project(
            root,
            [
                excepted_filler_project(root / "cases" / str(index), *case)
                for index, case in enumerate(EXCEPTED_FILLERS)
            ],
        )
    )


@pytest.mark.parametrize(
    "case,folder_name,contract_name,adapter_name", EXCEPTED_FILLERS
)
def test_excepted_unprefixed_fillers_keep_adapter_checks(
    excepted_filler_findings: tuple[int, list[dict[str, object]]],
    case: str,
    folder_name: str,
    contract_name: str,
    adapter_name: str,
) -> None:
    status, findings = excepted_filler_findings
    index = EXCEPTED_FILLERS.index((case, folder_name, contract_name, adapter_name))
    expected = "reads_adapter_directly" if case.startswith("reads_") else case
    # The finding names the case's mart or filler, numbered apart from the others.
    field = "fct_orders_base__orders" if expected.startswith("reads_") else adapter_name
    assert status == 1
    assert [
        f["field"] for f in findings if f["code"] == f"staging_contract.{expected}"
    ].count(apart(field, index)) == 1, findings
    assert f"staging_contract.{expected}" not in NOTES
