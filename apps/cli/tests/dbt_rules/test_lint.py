"""sqlfluff over dbt models, rendered by dbt so its macros are not undefined."""

import io
import tomllib
from collections.abc import Callable, Iterable
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

import pytest
from dbt_rules_support import write_project

from metrics_book.checks.tools import CONFIG
from metrics_book.conventions.load import Loaded, load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules import format as format_module
from metrics_book.dbt_rules import lint as lint_module
from metrics_book.dbt_rules.harness import Harness, HarnessError
from metrics_book.dbt_rules.lint import linter_settings, main

# dbt's own macros, a macro of the project, ref and source: what the jinja
# templater cannot render.
MODEL = """\
select
    cast(orders.order_id as {{ dbt.type_string() }}) as order_id,
    {{ dbt.datediff("orders.placed_date", "orders.shipped_date", "day") }}
        as days_to_ship,
    {{ shouted("orders.status") }} as status
from {{ ref("stg_acme__orders") }} as orders
"""
MACRO = "{% macro shouted(column) %}upper({{ column }}){% endmacro %}\n"
UPSTREAM = (
    "select 1 as order_id, 'open' as status, "
    "date '2026-10-01' as placed_date, date '2026-10-02' as shipped_date\n"
)
FILES = {
    "macros/shouted.sql": MACRO,
    "models/stg_acme__orders.sql": UPSTREAM,
    "models/orders.sql": MODEL,
}


def lint(
    *paths: Path,
    dialect: str = "duckdb",
    format_check: bool = False,
    catalog: Path | None = None,
) -> int:
    return main(
        (["--format-check"] if format_check else [])
        + [
            "--config",
            f"{CONFIG}/sqlfluff.cfg",
            "--dialect",
            dialect,
            *map(str, paths),
        ],
        catalog=catalog,
    )


BAD = "select 1 <> 2 as value\n"
SNAPSHOT = (
    "{% snapshot hidden %}{{ config(target_schema='snapshots', "
    "unique_key='value', strategy='check', check_cols='all') }}"
    + BAD
    + "{% endsnapshot %}"
)


def captured_lint(*paths: Path) -> tuple[int, str]:
    output = io.StringIO()
    with redirect_stdout(output):
        code = lint(*paths)
    return code, output.getvalue()


@pytest.fixture(scope="module")
def clean_run(
    tmp_path_factory: pytest.TempPathFactory,
) -> tuple[int, str, list[Path], list[Path]]:
    """One lint run over two projects that each pass for their own reason.

    first: dbt's and its own macros, an analysis, a snapshot, ignore files that
    would hide every model, and a flag that would stop dbt writing the manifest.
    second: the same models with a macro of the same name, rendered from its own
    project.
    """
    root = tmp_path_factory.mktemp("clean")
    first = write_project(
        root / "first",
        {
            **FILES,
            "analyses/query.sql": "select 1 as value\n",
            "snapshots/hidden.sql": SNAPSHOT.replace("<>", "!="),
        },
        name="first",
    )
    with (first / "dbt_project.yml").open("a") as output:
        output.write("flags: {write_json: false}\n")
    for folder in (first, first / "models"):
        (folder / ".sqlfluffignore").write_text("*.sql\n")
    second = write_project(root / "second", FILES, name="second")
    before = sorted(root.rglob("*"))
    code, output = captured_lint(
        first / "models/orders.sql",
        first / "analyses/query.sql",
        first / "snapshots/hidden.sql",
        second / "models/orders.sql",
    )
    return code, output, before, sorted(root.rglob("*"))


def test_a_model_using_dbts_macros_lints_clean(
    clean_run: tuple[int, str, list[Path], list[Path]],
) -> None:
    code, output, before, after = clean_run
    assert code == 0, output
    # Linting leaves nothing in the project.
    assert after == before


def test_each_project_is_rendered_with_its_own_macros(
    clean_run: tuple[int, str, list[Path], list[Path]],
) -> None:
    code, output, _, _ = clean_run
    assert code == 0, output


def test_ignore_files_cannot_hide_a_supplied_model(
    clean_run: tuple[int, str, list[Path], list[Path]],
) -> None:
    # A hidden model would be refused as not linted.
    code, output, _, _ = clean_run
    assert code == 0 and "did not lint" not in output, output


def test_an_analysis_is_linted_without_a_materialization(
    clean_run: tuple[int, str, list[Path], list[Path]],
) -> None:
    code, output, _, _ = clean_run
    assert code == 0 and "query.sql" not in output, output


def test_project_cannot_disable_compile_manifest(
    clean_run: tuple[int, str, list[Path], list[Path]],
) -> None:
    code, output, _, _ = clean_run
    assert code == 0, output


ODD_NAMES = ["../macros/etc/statement.sql", "line\nbreak.sql", "colour\x1b[0m.sql"]


@pytest.fixture(scope="module")
def failing_run(tmp_path_factory: pytest.TempPathFactory) -> tuple[int, str, Path]:
    """One lint run over one project where each file fails for its own reason."""
    project = write_project(
        tmp_path_factory.mktemp("failing") / "acme",
        {
            **FILES,
            "models/orders.sql": MODEL + "where 1 <> 2\n",
            "models/disabled.sql": "{{ config(enabled=false) }}\nselect 1 as value\n",
            "models/empty.sql": "",
            # Not supplied, in a folder git ignores, enabled only past parse.
            "models/logs/ignored.sql": "{{ config(enabled=(flags.WHICH != 'parse')) }}"
            "\nselect 1 as value where 1 <> 2\n",
            # Not supplied: every node of the manifest is linted.
            "models/hidden.sql": BAD,
            "analyses/hidden.sql": BAD,
            "snapshots/hidden.sql": SNAPSHOT,
            **{"elsewhere/" + name: "select 1 as value\n" for name in ODD_NAMES},
        },
    )
    (project / ".gitignore").write_text("logs/\n")
    code, output = captured_lint(
        project / "models/orders.sql",
        project / "models/disabled.sql",
        project / "models/empty.sql",
        *(project / "elsewhere" / name for name in ODD_NAMES),
    )
    return code, output, project


def lines_naming(output: str, name: str) -> list[str]:
    return [line for line in output.splitlines() if name in line]


def test_a_finding_fails_the_lint_and_is_named(
    failing_run: tuple[int, str, Path],
) -> None:
    code, output, project = failing_run
    assert code == 1
    [finding] = lines_naming(output, f"{project / 'models/orders.sql'}:")
    assert "CV01" in finding


def test_a_disabled_model_has_its_own_refusal(
    failing_run: tuple[int, str, Path],
) -> None:
    code, output, _ = failing_run
    assert code == 1
    [refusal] = lines_naming(output, "disabled.sql")
    assert "enable it or remove the file" in refusal
    assert "fix its compile error" not in refusal


def test_an_empty_model_is_refused(failing_run: tuple[int, str, Path]) -> None:
    code, output, _ = failing_run
    assert code == 1
    [refusal] = lines_naming(output, "empty.sql")
    assert "empty SQL file" in refusal


def test_lint_covers_unsupplied_nodes(failing_run: tuple[int, str, Path]) -> None:
    code, output, _ = failing_run
    assert code == 1
    assert any("CV01" in line for line in lines_naming(output, "ignored.sql")), output


def test_every_supplied_non_macro_is_in_the_json_result(
    failing_run: tuple[int, str, Path],
) -> None:
    code, output, _ = failing_run
    assert code == 1
    for tail in ("statement.sql'", "break.sql'", "0m.sql'"):
        assert tail in output, output


def test_a_model_dbt_cannot_compile_fails_the_lint(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "acme", {"models/orders.sql": 'select * from {{ ref("missing") }}\n'}
    )

    code = lint(project / "models/orders.sql")

    assert code == 1
    output = capsys.readouterr().out
    assert "SQLFLUFF_FAILED exit_code=2" in output
    assert "missing" in output


def test_a_path_outside_any_dbt_project_is_a_usage_error(tmp_path: Path) -> None:
    with pytest.raises(SystemExit) as raised:
        lint(tmp_path / "models/x.sql")

    assert raised.value.code == 2


def test_the_dbt_templater_is_pinned_to_the_version_of_sqlfluff(
    repo_root: Path,
) -> None:
    cli = tomllib.loads((repo_root / "apps/cli/pyproject.toml").read_text())
    pinned = dict(
        entry.replace(" ", "").split("==")
        for entry in cli["project"]["dependencies"]
        if "==" in entry
    )

    assert pinned["sqlfluff-templater-dbt"] == pinned["sqlfluff"]


def test_a_skipped_model_names_its_compile_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    model = (
        "{% if execute %}{{ exceptions.raise_compiler_error('compile_probe') }}"
        "{% endif %}\nselect 1 as value\n"
    )
    project = write_project(tmp_path / "acme", {"models/skipped.sql": model})
    assert lint(project / "models/skipped.sql") == 1
    output = capsys.readouterr().out
    assert "skipped.sql" in output and "fix its compile error" in output.lower()


def test_manifest_nodes_are_linted(failing_run: tuple[int, str, Path]) -> None:
    code, output, _ = failing_run
    assert code == 1
    for folder in ("models", "analyses", "snapshots"):
        assert any(
            "CV01" in line for line in lines_naming(output, f"{folder}/hidden.sql")
        ), output


def test_a_supplied_snapshot_lints_clean(
    clean_run: tuple[int, str, list[Path], list[Path]],
) -> None:
    code, output, _, _ = clean_run
    assert code == 0 and "hidden.sql" not in output, output


def test_the_format_check_covers_unsupplied_nodes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "acme",
        {
            "models/good.sql": "select 1 as value\n",
            "models/hidden.sql": "SELECT    1 AS value\n",
            "analyses/hidden.sql": "SELECT    1 AS value\n",
        },
    )
    assert lint(project / "models/good.sql", format_check=True) == 1
    output = capsys.readouterr().out
    for folder in ("models", "analyses"):
        assert f"{folder}/hidden.sql" in output


@pytest.mark.parametrize(
    "mode",
    [
        "overlap",
        "outside",
        "directive",
        "unicode_directive",
        "render_directive",
    ],
)
def test_lint_refuses_hidden_or_self_configuring_nodes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], mode: str
) -> None:
    bodies = {
        "overlap": "{% macro unused() %}{% endmacro %}\n{% if execute %}"
        "{{ exceptions.raise_compiler_error('x') }}{% endif %}\nselect 1 as value\n",
        "outside": "select 1 as value\n",
        "directive": "-- SQLFLUFF:rules:CV01\nselect 1 as value\n",
        "render_directive": (
            "{{ '-- sql' ~ 'fluff:exclude_rules:CV01' }}\nselect 1 as value\n"
        ),
        "unicode_directive": "-- \u017fqlfluff:rules:CV01\nselect 1 as value\n",
    }
    project = write_project(tmp_path / "acme", {"models/good.sql": bodies[mode]})
    config = {
        "overlap": "macro-paths: [macros, models]\n",
        "outside": "model-paths: [models, ../outside]\n",
    }
    with (project / "dbt_project.yml").open("a") as output:
        output.write(config.get(mode, ""))
    if mode == "outside":
        (tmp_path / "outside").mkdir()
        (tmp_path / "outside/escaped.sql").write_text(bodies[mode])
    assert lint(project / "models/good.sql") == 1
    message = "remove" if mode.endswith("directive") else mode
    message = {"overlap": "did not lint"}.get(mode, message)
    assert message in capsys.readouterr().out


@pytest.mark.parametrize(
    ("dialect", "extra", "deadline", "per_child", "end"),
    [
        ("duckdb", [], None, None, 1000 + 1740),
        ("duckdb", [], "600", None, 1000 + 540),
        ("duckdb", [], "40", None, 1000 + 20),
        ("duckdb", ["--timeout-seconds", "7"], None, 7, 1000 + 1740),
        ("bigquery", [], None, 60, 1000 + 1740),
        ("bigquery", [], "600", 60, 1000 + 540),
        ("bigquery", ["--timeout-seconds", "7"], None, 7, 1000 + 1740),
    ],
)
def test_the_harness_gets_a_per_child_bound_and_the_runs_end(
    dialect: str,
    extra: list[str],
    deadline: str | None,
    per_child: float | None,
    end: float,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.dbt_rules import lint as module

    if deadline is None:
        monkeypatch.delenv("MB_CHECK_DEADLINE_SECONDS", raising=False)
    else:
        monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", deadline)
    monkeypatch.setattr(module, "monotonic", lambda: 1000.0)
    seen: list[tuple[float | None, float | None]] = []

    def stop(
        *_: object,
        timeout_seconds: float | None = None,
        end_seconds: float | None = None,
        **__: object,
    ) -> None:
        seen.append((timeout_seconds, end_seconds))
        raise HarnessError("stop here")

    monkeypatch.setattr(module, "dev_harness", stop)
    project = write_project(tmp_path / "acme", FILES)
    main(
        [
            "--config",
            f"{CONFIG}/sqlfluff.cfg",
            "--dialect",
            dialect,
            *extra,
            str(project),
        ]
    )
    assert seen == [(per_child, end)]


def test_a_bad_check_deadline_is_a_usage_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "soon")
    project = write_project(tmp_path / "acme", FILES)
    with pytest.raises(SystemExit) as error:
        main(
            ["--config", f"{CONFIG}/sqlfluff.cfg", "--dialect", "duckdb", str(project)]
        )
    assert error.value.code == 2


def test_dbt_process_errors_report_only_the_class(tmp_path: Path) -> None:
    harness = Harness(tmp_path, tmp_path, {})
    with pytest.raises(HarnessError) as caught:
        harness.run([str(tmp_path / "private-command")], what="dbt")
    assert str(caught.value) == (
        "DBT_TOOL_FAILED exit_code=unavailable exception=FileNotFoundError"
    )


def test_dependency_failure_keeps_the_exit_code_but_not_dbt_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "acme", {"models/orders.sql": "select 1 as value\n"}
    )
    (project / "packages.yml").write_text("packages: [{local: private-package}]\n")
    assert lint(project / "models/orders.sql") == 1
    output = capsys.readouterr().out
    # dbt's own output can carry a package URL's credentials, so only the
    # exit code is kept.
    assert "dbt deps exited 2" in output
    assert "SQLFLUFF_FAILED exit_code=2" in output
    assert "private-package" not in output


def test_format_check_loads_conventions_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capfd: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "transform", {"models/own.sql": "select 1 as value\n"}
    )
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    loaded = []
    load = load_conventions

    def counted(root: Path) -> Loaded | None:
        loaded.append(root)
        return load(root)

    monkeypatch.setattr(lint_module, "load_conventions", counted)
    monkeypatch.setattr(format_module, "load_conventions", counted)
    assert lint(project, format_check=True) == 0, capfd.readouterr()
    assert loaded == [tmp_path]


def test_many_processes_find_what_one_finds(monkeypatch: pytest.MonkeyPatch) -> None:
    config = Path(f"{CONFIG}/sqlfluff.cfg").read_text()
    settings = [
        linter_settings(config, "duckdb", Conventions(not_equal="ansi")),
        linter_settings(config, "duckdb", DEFAULTS),
    ]
    sql = [
        "select 1 as value\n",
        "select 1 <> 2 as value\n",
        "select 1 != 2 as value,\n    3 other\n",
        "select from from\n",
    ]
    models = [
        (linter, text, f"models/{linter}_{number}.sql")
        for linter in (0, 1)
        for number, text in enumerate(sql)
    ]
    started = []

    class Pool(ProcessPoolExecutor):
        def __init__(self, processes: int, **kwargs: Any) -> None:
            started.append(processes)
            super().__init__(processes, **kwargs)

    monkeypatch.setattr(lint_module, "ProcessPoolExecutor", Pool)
    monkeypatch.setattr(lint_module, "usable_cpus", lambda _: (3, "affinity"))
    monkeypatch.setattr(lint_module, "container_memory_limit", lambda _: None)
    one = lint_module.lint_all(models, settings)
    assert started == []
    monkeypatch.setattr(lint_module, "MODELS_PER_PROCESS", 1)
    assert lint_module.lint_all(models, settings) == one
    assert started == [3]
    assert [[code for _, code, _ in found] for found in one] == [
        [],
        [],
        ["CV01", "AL02"],
        ["PRS"],
        [],
        ["CV01"],
        ["AL02"],
        ["PRS"],
    ]

    class BrokenPool(Pool):
        def map(self, fn: Callable[..., Any], *_: Iterable[Any], **__: Any) -> Any:
            raise BrokenProcessPool("a process was ended")

    monkeypatch.setattr(lint_module, "ProcessPoolExecutor", BrokenPool)
    assert lint_module.lint_all(models, settings) == one
    assert started == [3, 3]


@pytest.mark.parametrize(
    ("cpus", "memory_mib", "models", "expected"),
    [
        (12, None, 400, 8),
        (12, None, 20, 2),
        (3, None, 400, 3),
        (1, 3072, 400, 1),
        (12, 3072, 400, 6),
        (12, 512, 400, 1),
        (12, 256, 400, 0),
    ],
)
def test_processes_stay_within_the_containers_limits(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    cpus: int,
    memory_mib: int | None,
    models: int,
    expected: int,
) -> None:
    limit = "max" if memory_mib is None else str(memory_mib * 2**20)
    (tmp_path / "memory.max").write_text(limit)
    monkeypatch.setattr(lint_module, "CGROUP", tmp_path)
    monkeypatch.setattr(lint_module, "usable_cpus", lambda _: (cpus, "cgroup"))
    assert lint_module.processes_for(models) == expected
