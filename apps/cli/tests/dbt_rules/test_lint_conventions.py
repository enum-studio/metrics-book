import json
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.checks.tools import CONFIG, SQLFMT, words
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, SQL_RULES
from metrics_book.dbt_rules.format import format_invocations
from metrics_book.dbt_rules.lint import configured_linter, main
from metrics_book.templates.library import installed_templates
from metrics_book.templates.lock import Installed, write_lock

TEMPLATE = next(each for each in installed_templates() if each.id == "ecommerce")
LOCKED = next(
    path
    for path in TEMPLATE.files()
    if path.startswith("transform/models/") and path.endswith(".sql")
)


def lock_bundled(root: Path) -> None:
    write_lock(root, {TEMPLATE.id: Installed(TEMPLATE.version, {LOCKED: "a" * 64})})


@pytest.mark.parametrize(
    ("rule_id", "sql"),
    [
        ("sql.table_aliases", "select a.id from orders a\n"),
        ("sql.column_aliases", "select 1 value\n"),
        ("sql.join_qualification", "select a.id from a join b on a.id = b.id\n"),
        ("sql.not_equal", "select 1 <> 2 as value\n"),
        ("sql.qualified_references", "select id from a inner join b on a.id = b.id\n"),
    ],
)
def test_each_sql_rule_can_be_off(rule_id: str, sql: str) -> None:

    def codes(off: frozenset[str]) -> set[str]:
        linter = configured_linter(
            (CONFIG / "sqlfluff.cfg").read_text(), "duckdb", replace(DEFAULTS, off=off)
        )
        return {v.rule_code() for v in linter.lint_string(sql).get_violations()}

    code = next(code for name, _, code, _ in SQL_RULES if name == rule_id)
    assert code in codes(frozenset())
    assert code not in codes(frozenset({rule_id}))


# Each option decides only its own rule, so each value is shown once.
@pytest.mark.parametrize(
    ("style", "not_equal"),
    [("inner", "c_style"), ("outer", "ansi"), ("both", "consistent")],
)
def test_fixed_enum_options_reach_sqlfluff(
    style: str, not_equal: str, tmp_path: Path
) -> None:

    (tmp_path / "conventions.yml").write_text(
        f"format: 1\nsql:\n  join_qualification: {style}\n  not_equal: {not_equal}\n"
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    linter = configured_linter(
        (CONFIG / "sqlfluff.cfg").read_text(), "duckdb", loaded.conventions
    )
    sql = "select a.id from a join b on a.id = b.id where a.id <> 2\n"
    codes = {v.rule_code() for v in linter.lint_string(sql).get_violations()}
    assert ("AM05" in codes) == (style in {"inner", "both"})
    assert ("CV01" in codes) == (not_equal == "c_style")


def test_lint_keeps_template_defaults_and_emits_rule_ids(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "transform",
        {
            "models/own.sql": "select 1 <> 2 as value\n",
            LOCKED.removeprefix("transform/"): "select 1 <> 2 as value\n",
        },
    )
    lock_bundled(tmp_path)
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nsql: {not_equal: ansi, line_length: 60}\nexceptions:\n"
        f"- {{rule: sql.not_equal, path: {LOCKED}, reason: Legacy}}\n"
    )
    own = project / "models/own.sql"
    own.write_text("select 1 as first_column, 2 as second_column, 3 as third_column\n")
    subprocess.run([*words(SQLFMT), "--line-length", "60", str(own)], check=True)
    assert (
        subprocess.run(
            [*words(SQLFMT), "--check", str(own)], capture_output=True, check=False
        ).returncode
        == 1
    )
    (project / ".sqlfluff").write_text("[sqlfluff]\nexclude_rules = CV01\n")
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    captures: list[dict[str, object]] = []
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                "--json",
                "--format-check",
                str(project / "models/own.sql"),
            ],
            captures=captures,
        )
        == 1
    )
    result = json.loads(capsys.readouterr().out)
    assert len(captures) == 1
    assert (
        len(
            format_invocations(
                tmp_path, [own, tmp_path / LOCKED], loaded=load_conventions(tmp_path)
            )
        )
        == 2
    )
    assert result["exceptions_matched"] == []
    assert before == {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    assert [(f["file"], f["rule_id"], f["check"]) for f in result["findings"]] == [
        (str(tmp_path / LOCKED), "sql.not_equal", "sqlfluff_lint templates")
    ]


def test_absent_conventions_keep_tool_argv_on_the_example(repo_root: Path) -> None:

    root = repo_root / "examples/ecommerce"
    paths = [Path("transform/models/own.sql"), Path("transform/macros/profiling.sql")]
    loaded = load_conventions(root)
    assert loaded is None
    [invocation] = format_invocations(root, paths, ("--check",), loaded=loaded)
    assert (invocation.name, invocation.argv) == (
        "sqlfmt",
        (*words(SQLFMT), "--check", "--", *map(str, paths)),
    )


def test_absent_conventions_keep_lint_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "transform",
        {
            "models/orders.sql": "select 1 <> 2 as value\n",
        },
    )
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                str(project),
            ]
        )
        == 1
    )
    assert capsys.readouterr().out == (
        f"{project}/models/orders.sql:1: CV01: "
        "Consistent usage of '!=' or '<>' for \"not equal to\" operator.\n"
    )
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                "--json",
                str(project),
            ]
        )
        == 1
    )
    assert "findings" not in json.loads(capsys.readouterr().out)


@pytest.mark.parametrize("sql", ["select 1 as value\n", "SELECT 1 AS value\n"])
def test_sqlfmt_wrapper_preserves_legacy_output_and_exit(
    tmp_path: Path, sql: str
) -> None:
    (tmp_path / "model.sql").write_text(sql)
    old = subprocess.run(
        [*words(SQLFMT), "--check", "model.sql"],
        cwd=tmp_path,
        capture_output=True,
        check=False,
        timeout=60,
    )
    new = subprocess.run(
        [*words("{python} -m metrics_book.dbt_rules.format"), "--check", "model.sql"],
        cwd=tmp_path,
        capture_output=True,
        check=False,
        timeout=60,
    )
    assert old.returncode == int(sql.startswith("SELECT"))
    assert (new.returncode, new.stdout, new.stderr) == (
        old.returncode,
        old.stdout,
        old.stderr,
    )


@pytest.mark.parametrize("failure", ["none", "project", "templates", "both"])
def test_sqlfmt_wrapper_labels_every_group_line_and_runs_both(
    tmp_path: Path, failure: str
) -> None:
    folder = tmp_path / "transform/models/templates/sample"
    folder.mkdir(parents=True)
    own = (folder / "own.sql").relative_to(tmp_path)
    locked = Path(LOCKED)
    (tmp_path / locked).parent.mkdir(parents=True)
    long = "select " + ", ".join(f"{i} as column_{i}" for i in range(5)) + "\n"
    (tmp_path / own).write_text(
        long if failure in {"project", "both"} else "select 1 as value\n"
    )
    (tmp_path / locked).write_text(
        long.upper() if failure in {"templates", "both"} else long
    )
    (tmp_path / "conventions.yml").write_text("format: 1\nsql: {line_length: 60}\n")
    lock_bundled(tmp_path)
    expected = [
        subprocess.run(
            [*words(SQLFMT), "--line-length", length, "--check", str(path)],
            cwd=tmp_path,
            capture_output=True,
            check=False,
            timeout=60,
        )
        for length, path in [("60", own), ("88", locked)]
    ]
    actual = subprocess.run(
        [
            *words("{python} -m metrics_book.dbt_rules.format"),
            "--check",
            str(own),
            str(locked),
        ],
        cwd=tmp_path,
        capture_output=True,
        check=False,
        timeout=60,
    )
    assert actual.returncode == int(failure != "none")
    for stream in ("stdout", "stderr"):
        assert getattr(actual, stream) == b"".join(
            name + b": " + line
            for name, result in zip(
                (b"sqlfmt", b"sqlfmt templates"), expected, strict=True
            )
            for line in getattr(result, stream).splitlines(keepends=True)
        )


def test_lint_house_output_is_json_lines_with_exact_source_exceptions(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # Without the exception orders.sql is found: it is the house project's file in
    # test_mixed_projects_emit_every_finding_as_json.
    project = write_project(
        tmp_path / "transform",
        {
            "models/orders.sql": "select 1 <> 2 as value\n",
            "models/other.sql": "select 1 <> 2 as value\n",
        },
    )
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nexceptions:\n- {rule: sql.not_equal, "
        "path: transform/models/orders.sql, reason: Legacy}\n"
    )
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                str(project),
            ]
        )
        == 1
    )
    captured = capsys.readouterr()
    assert captured.err == ""
    records = [json.loads(line) for line in captured.out.splitlines()]
    assert [r["file"] for r in records if "rule_id" in r] == [
        str(project / "models/other.sql")
    ]
    assert [r for r in records if "exception_matched" in r] == [
        {
            "exception_matched": {
                "rule": "sql.not_equal",
                "path": "transform/models/orders.sql",
            }
        }
    ]


@pytest.mark.parametrize("sql", ["", "select from"])
def test_lint_house_failure_is_one_json_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], sql: str
) -> None:
    project = write_project(tmp_path / "transform", {"models/orders.sql": sql})
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                str(project),
            ]
        )
        == 1
    )
    assert set(json.loads(capsys.readouterr().out)) == {"could_not_run"}


def test_house_style_uses_explicit_config(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path / "transform", {"models/orders.sql": "select 1 <> 2 as value\n"}
    )
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    config = tmp_path / "explicit.cfg"
    config.write_text("[sqlfluff]\nrules = CV01\nexclude_rules = CV01\n")
    assert main(["--config", str(config), "--dialect", "duckdb", str(project)]) == 0
    assert capsys.readouterr().out == ""
    config.write_text("invalid config")
    assert main(["--config", str(config), "--dialect", "duckdb", str(project)]) == 1
    assert set(json.loads(capsys.readouterr().out)) == {"could_not_run"}


def test_mixed_projects_emit_every_finding_as_json(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    projects = [
        write_project(
            tmp_path / name / "transform",
            {
                "models/orders.sql": "select 1 <> 2 as value\n",
                "models/clean.sql": "select 1 != 2 as value\n",
            },
        )
        for name in ("house", "legacy")
    ]
    # An SQL exception for a file with no finding is never reported as matched.
    (projects[0].parent / "conventions.yml").write_text(
        "format: 1\nexceptions:\n- {rule: sql.not_equal, "
        "path: transform/models/clean.sql, reason: Legacy}\n"
    )
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                *map(str, projects),
            ]
        )
        == 1
    )
    captured = capsys.readouterr()
    assert captured.err == ""
    findings = [json.loads(line) for line in captured.out.splitlines()]
    assert not [f for f in findings if "exception_matched" in f]
    assert {f["file"] for f in findings} == {
        str(p / "models/orders.sql") for p in projects
    }
    assert all(f["rule_id"] == "sql.not_equal" for f in findings)


def test_sqlfluff_config_round_trip_keeps_defaults() -> None:
    text = (CONFIG / "sqlfluff.cfg").read_text()
    legacy = list(configured_linter(text, "duckdb").config.iter_vals())
    house = list(configured_linter(text, "duckdb", DEFAULTS).config.iter_vals())
    assert legacy == house


@pytest.mark.parametrize("linked", [False, True])
def test_lint_house_symlink_keeps_its_written_path(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], linked: bool
) -> None:
    project = write_project(
        tmp_path / "transform",
        {LOCKED.removeprefix("transform/"): "select 1 != 2 as value\n"},
    )
    own = project / "models/own.sql"
    own.symlink_to(tmp_path / LOCKED)
    lock_bundled(tmp_path)
    (tmp_path / "conventions.yml").write_text("format: 1\nsql: {not_equal: ansi}\n")
    if linked:
        alias = tmp_path / "alias"
        alias.symlink_to(tmp_path, target_is_directory=True)
        project, own = alias / "transform", alias / "transform/models/own.sql"
    supplied = own.parent / ".." / "models" / own.name if linked else project
    assert (
        main(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                str(supplied),
            ]
        )
        == 1
    )
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [f["file"] for f in findings] == [str(own)]


def test_format_rejects_outside_operands(tmp_path: Path) -> None:
    from metrics_book.output.refusal import RefusalError

    (tmp_path / "conventions.yml").write_text("format: 1\n")
    with pytest.raises(RefusalError, match="outside"):
        format_invocations(
            tmp_path,
            [tmp_path.parent / "outside.sql"],
            loaded=load_conventions(tmp_path),
        )


@pytest.mark.parametrize("conventions", [False, True])
def test_format_from_dbt_folder_separates_option_like_operands(
    tmp_path: Path, conventions: bool
) -> None:
    project = write_project(tmp_path / "transform", {"--config=evil.sql": "select 1\n"})
    if conventions:
        (tmp_path / "conventions.yml").write_text("format: 1\n")
    result = subprocess.run(
        [
            *words("{python} -m metrics_book.dbt_rules.format"),
            "--check",
            "--",
            "--config=evil.sql",
        ],
        cwd=project,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stderr.startswith("sqlfmt:") == conventions


@pytest.mark.parametrize("conventions", [False, True])
def test_format_check_skips_a_symlink_to_a_file_outside_the_project(
    tmp_path: Path, conventions: bool
) -> None:
    shared = tmp_path / "shared/macro.sql"
    shared.parent.mkdir()
    shared.write_text("select   1\n")
    project = write_project(
        tmp_path / "fixture/transform", {"models/own.sql": "select 1\n"}
    )
    (project / "macros").mkdir()
    (project / "macros/macro.sql").symlink_to(shared)
    if conventions:
        (project.parent / "conventions.yml").write_text("format: 1\n")
    result = subprocess.run(
        [
            *words("{python} -m metrics_book.dbt_rules.format"),
            "--check",
            "--",
            "macros/macro.sql",
            "models/own.sql",
        ],
        cwd=project,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "1 file passed" in result.stderr
    assert shared.read_text() == "select   1\n"


@pytest.mark.parametrize("house", [False, True])
@pytest.mark.parametrize("second_project", [False, True])
def test_format_groups_files_from_two_trees(
    tmp_path: Path, house: bool, second_project: bool
) -> None:
    first = write_project(tmp_path / "example/transform", {}) / "models/first.sql"
    second = tmp_path / "template/transform/models/second.sql"
    if second_project:
        write_project(second.parents[1], {})
    for path, length in ((first, 60), (second, 100 if second_project else 88)):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            "select 1 as first_column, 2 as second_column, 3 as third_column\n"
        )
        if house and (path == first or second_project):
            (path.parents[2] / "conventions.yml").write_text(
                f"format: 1\nsql: {{line_length: {length}}}\n"
            )
        subprocess.run(
            [
                *words(SQLFMT),
                "--line-length",
                str(length if house else 88),
                "--",
                str(path),
            ],
            check=True,
            capture_output=True,
        )
    argv = [
        *words("{python} -m metrics_book.dbt_rules.format"),
        "--check",
        str(first),
        str(second),
    ]
    result = subprocess.run(argv, cwd=tmp_path, capture_output=True, check=False)
    assert result.returncode == 0, result.stderr
    second.write_text("SELECT 1 AS value\n")
    assert (
        subprocess.run(argv, cwd=tmp_path, capture_output=True, check=False).returncode
        == 1
    )
