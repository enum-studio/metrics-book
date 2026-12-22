"""anfra entry points with recorded replies and retained real parser coverage."""

import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest
import yaml
from anfra_check_support import (
    CORE_COMPOSE,
    DATASET,
    DATASET_FILE,
    MODEL,
    MODEL_FILE,
    REPORT,
    REPORT_FILE,
    VALID,
    write,
    write_root,
)
from cli_support import minimal_compose

from metrics_book.anfra_check.__main__ import main
from metrics_book.anfra_check.check import _complaints
from metrics_book.dev.images import base_images

LITERALS = "a report's queries must be literals, so mb check can validate them"


@pytest.mark.parametrize("template", [False, True])
def test_root_pins_shipped_images(tmp_path: Path, template: bool) -> None:
    write_root(tmp_path, template=template)
    compose = tmp_path / ("stack/compose.yml" if template else "compose.yml")
    assert base_images(compose) == base_images(CORE_COMPOSE)


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)


def check(capsys: pytest.CaptureFixture[str], *paths: str) -> tuple[int, list[str]]:
    code = main(list(paths))
    return code, capsys.readouterr().out.splitlines()


@pytest.fixture(name="check")
def real_check(docker_engine: None) -> Callable[..., tuple[int, list[str]]]:
    return check


def test_a_valid_root_passes_with_no_output(
    check: Callable[..., tuple[int, list[str]]],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    write_root(tmp_path)

    assert check(capsys, f"semantic/{DATASET_FILE}") == (0, [])


def test_a_template_root_runs_in_the_image_the_core_pins(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write_root(tmp_path, template=True)

    assert check(capsys, f"templates/ecommerce/semantic/{REPORT_FILE}") == (0, [])


def test_a_metric_over_a_missing_column_names_its_file_and_line(
    check: Callable[..., tuple[int, list[str]]],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    broken = DATASET.replace("net_sales_excl_vat_eur", "refund_amount_eur")
    write_root(tmp_path, {**VALID, DATASET_FILE: broken})

    code, lines = check(capsys, f"semantic/{DATASET_FILE}")

    assert code == 1
    assert lines[0].startswith(f"semantic/{DATASET_FILE}:7: ")
    assert "refund_amount_eur" in lines[0]


def test_a_dataset_in_a_subfolder_is_named_by_its_path_under_the_root(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    label_missing = DATASET.replace("  label: 'Sales'\n", "")
    write_root(tmp_path, {**VALID, "datasets/a/b.dataset.aml": label_missing})

    code, lines = check(capsys, "semantic/datasets/a/b.dataset.aml")

    assert code == 1
    assert lines[0].startswith("semantic/datasets/a/b.dataset.aml:")


def test_anfras_data_app_warning_is_left_out_of_a_failed_validate() -> None:
    # anfra 0.28.0's answer to a model it cannot read, in a root whose report
    # lists no datasets: only the model's error is the project's to fix.
    answer = subprocess.CompletedProcess(
        ["anfra", "validate"],
        1,
        stdout=yaml.safe_dump(
            {
                "valid": False,
                "diagnostics": [
                    {
                        "filePath": MODEL_FILE,
                        "message": "Unexpected '}'",
                        "row": 24,
                        "col": 1,
                    }
                ],
                "reports": [
                    {
                        "validator": "data_app",
                        "filePath": REPORT_FILE,
                        "type": "data_app",
                        "severity": "warning",
                        "message": "It doesn't list the datasets it uses.",
                    }
                ],
            }
        ),
        stderr="",
    )

    assert _complaints(answer) == [(MODEL_FILE, 24, "Unexpected '}'")]


def test_a_report_names_each_broken_query_and_filter_with_its_line(
    check: Callable[..., tuple[int, list[str]]],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # One anfra run shows both defects: a missing metric in a query, and a missing
    # field in a filter.
    report = REPORT.replace("measures { total_net_sales }", "measures { nope }")
    report = report.replace("fct_orders.country_code',", "fct_orders.missing_field',")
    write_root(tmp_path, {**VALID, REPORT_FILE: report})

    code, lines = check(capsys, f"semantic/{REPORT_FILE}")

    assert code == 1
    query, filter_line = lines
    # The aql opens on line 6 of the report, and the measures are 3 lines into it.
    assert query.startswith(f"semantic/{REPORT_FILE}:9: query 'trend': ")
    assert "nope" in query
    assert filter_line.startswith(f"semantic/{REPORT_FILE}:15: filter 'country': ")
    assert "missing_field" in filter_line


def test_a_filter_on_a_dataset_metric_is_checked_as_a_metric(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = REPORT.replace("fct_orders.country_code',", "total_net_sales',")
    write_root(tmp_path, {**VALID, REPORT_FILE: report})

    assert check(capsys, f"semantic/{REPORT_FILE}") == (0, [])


def test_a_filter_on_a_metric_the_dataset_lacks_names_the_report_and_the_filter(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    report = REPORT.replace("fct_orders.country_code',", "nope',")
    write_root(tmp_path, {**VALID, REPORT_FILE: report})

    code, lines = check(capsys, f"semantic/{REPORT_FILE}")

    assert code == 1
    (line,) = lines
    assert line.startswith(f"semantic/{REPORT_FILE}:15: filter 'country': ")


@pytest.mark.parametrize(
    "report",
    [
        REPORT.replace("measures { total_net_sales }", "measures { ${metric} }"),
        REPORT.replace("dataset: 'sales',\n    aql", "dataset: name,\n    aql"),
    ],
    ids=["interpolated aql", "dataset from a variable"],
)
def test_a_query_that_is_not_a_literal_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], report: str
) -> None:
    write_root(tmp_path, {**VALID, REPORT_FILE: report})

    code, lines = check(capsys, f"semantic/{REPORT_FILE}")

    assert code == 1
    assert lines == [f"semantic/{REPORT_FILE}:4: query 'trend': {LITERALS}"]


def test_a_changed_file_outside_every_root_is_ignored(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write(tmp_path / "stack/probe/broken/no_label.dataset.aml", "Dataset x {")
    write(tmp_path / "semantic/models/stray.model.aml", "Model x {")

    assert check(capsys, "stack/probe/broken/no_label.dataset.aml") == (0, [])
    assert check(capsys, "semantic/models/stray.model.aml") == (0, [])


def test_a_skill_under_a_root_is_never_copied_for_anfra_to_read(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write_root(tmp_path, {**VALID, ".claude/skills/aml/example.aml": "Model x {"})

    assert check(capsys, f"semantic/{MODEL_FILE}") == (0, [])


def test_one_check_covers_every_root_the_files_fall_in(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write_root(tmp_path)
    write_root(tmp_path, {**VALID, MODEL_FILE: MODEL + "}"}, template=True)

    code, lines = check(
        capsys,
        f"semantic/{MODEL_FILE}",
        f"templates/ecommerce/semantic/{MODEL_FILE}",
    )

    assert code == 1
    assert all(line.startswith("templates/ecommerce/semantic/") for line in lines)


def test_without_docker_the_check_fails_and_says_what_to_install(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    write_root(tmp_path)
    monkeypatch.setenv("PATH", "")

    code, lines = check(capsys, f"semantic/{MODEL_FILE}")

    assert code == 1
    assert len(lines) == 1
    assert "docker is not installed" in lines[0]


def test_an_image_that_is_not_pulled_fails_and_says_how_to_pull_it(
    check: Callable[..., tuple[int, list[str]]],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    write_root(tmp_path)
    compose = minimal_compose()
    compose["x-base-images"]["anfra"] = "ghcr.io/holistics/anfra:0.0.1"
    (tmp_path / "compose.yml").write_text(yaml.safe_dump(compose))

    code, lines = check(capsys, f"semantic/{MODEL_FILE}")

    assert code == 1
    assert len(lines) == 1
    assert "docker pull ghcr.io/holistics/anfra:0.0.1" in lines[0]


def test_recorded_answers_refuse_a_changed_image(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest
) -> None:
    import anfra_answers_support as answers

    cassette = tmp_path / "answers.jsonl"
    cassette.write_text(f'"changed"\n[]\n["anfra_check::{request.node.name}", []]\n')
    monkeypatch.setattr(answers, "CASSETTE", cassette)
    monkeypatch.delenv("MB_RECORD_ANFRA", raising=False)
    replay = answers.canned_answers(request, monkeypatch)
    with pytest.raises(AssertionError, match="MB_RECORD_ANFRA=1"), replay:
        pass
