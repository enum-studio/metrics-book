import json
from pathlib import Path
from typing import Any

import pytest
from _pytest.mark.structures import ParameterSet
from check_support import Scanner
from check_support import scan as scan_repository
from cli_support import Repository

from metrics_book.assets import ASSETS
from metrics_book.checks.builtin import SEMGREP
from metrics_book.checks.runner import subprocess_runner
from metrics_book.checks.semgrep import process_report, refuse_source_bytes


def test_sql_formatting_rule_copies_match(repo_root: Path) -> None:
    rule = "no_sql_built_by_string_formatting.yml"
    assert (repo_root / ".semgrep/rules" / rule).read_bytes() == (
        ASSETS / "semgrep" / rule
    ).read_bytes()


SQL_PREFIXES = ["", "match value:\n    case _: pass\n"]
SQL_BUILDERS = pytest.mark.parametrize(
    "expression",
    [
        '"".join(["select ", value])',
        'str.format("select {}", value)',
        '"select {value}".format_map({"value": value})',
        'string.Template("select $value").substitute(value=value)',
        'Template("select $value").safe_substitute(value=value)',
        "template % value",
    ],
)
type FormReports = dict[tuple[str, str], tuple[str, str, int, Path]]


def scan_forms(
    root: Path, filename: str, sources: dict[tuple[str, str], str]
) -> FormReports:
    repository = Repository(root)
    paths = {case: f"case_{index}/{filename}" for index, case in enumerate(sources)}
    for case, text in sources.items():
        repository.write(paths[case], text)
    result = scan_repository(
        repository, [*SEMGREP, "--config", str(ASSETS / "semgrep")]
    )
    report = json.loads(result.stdout)
    known_paths = set(paths.values())
    assert all(hit["path"] in known_paths for hit in report["results"])
    assert all(error["path"] in known_paths for error in report["errors"])
    reports = {}
    for case, path in paths.items():
        own_report: dict[str, Any] = {
            **report,
            "results": [hit for hit in report["results"] if hit["path"] == path],
            "errors": [error for error in report["errors"] if error["path"] == path],
        }
        reports[case] = (json.dumps(own_report), result.stderr, result.returncode, root)
    return reports


def builder_source(prefix: str, expression: str) -> str:
    return (
        "import string\nfrom string import Template\n"
        + prefix
        + f"query = {expression}\nc.execute(query)\n"
        + f'c.execute("select %s", ({expression},))\n'
    )


@pytest.fixture(scope="module")
def sql_builder_reports(
    tmp_path_factory: pytest.TempPathFactory, docker_engine: None
) -> FormReports:
    return scan_forms(
        tmp_path_factory.mktemp("builders"),
        "builders.py",
        {
            (prefix, expression): builder_source(prefix, expression)
            for expression in SQL_BUILDERS.args[1]
            for prefix in SQL_PREFIXES
        },
    )


@pytest.mark.parametrize("prefix", SQL_PREFIXES)
@SQL_BUILDERS
def test_other_sql_string_builders_refuse(
    sql_builder_reports: FormReports, prefix: str, expression: str
) -> None:
    output, _, _, _ = sql_builder_reports[prefix, expression]
    report = json.loads(output)
    assert report["errors"] == []
    assert [(hit["check_id"], hit["start"]["line"]) for hit in report["results"]] == [
        ("mb.semgrep.no-sql-built-by-string-formatting-python", 4 + prefix.count("\n"))
    ]


@pytest.mark.parametrize(
    "source,text,signal",
    [
        (
            "unsafe.py",
            'match e:\n    case _: pass\nc.execute(f"select {e}")\n',
            "no-sql-built-by-string-formatting-python",
        ),
        (
            "raw.py",
            'match e:\n    case _: pass\nc.execute(rf"select {e}")\n',
            "Syntax error",
        ),
        ("apps/unsafe.ts", "class C { static { fetch(evil); } }", "PartialParsing"),
        ("apps/unsafe.ts", "enum E { A = fetch(evil) as any }", "enum"),
        (
            "apps/long.ts",
            "enum E {\n" + "// gap\n" * 12 + "A = fetch(evil) as any }",
            "enum",
        ),
        ("apps/dollar.ts", "enum $E { A = fetch(evil) as any }", "enum"),
        ("apps/unicode.ts", "enum É { A = fetch(evil) as any }", "enum"),
        ("apps/comment.ts", "enum /*x*/ E { A = fetch(evil) as any }", "enum"),
        ("apps/escaped.ts", r"enum \u0045 { A = fetch(evil) as any }", "enum"),
        ("apps/bom.ts", "enum\ufeffE { A = fetch(evil) as any }", "enum"),
        ("apps/nbsp.ts", "enum\u00a0E { A = fetch(evil) as any }", "enum"),
        ("apps/separator.ts", "// a\u2028fetch(evil);", "no-fetch"),
        ("apps/separator.ts", "// a\u2029fetch(evil);", "no-fetch"),
    ],
)
def test_unscanned_forms_refuse(
    scan: Scanner, repository: Repository, source: str, text: str, signal: str
) -> None:
    repository.write(source, text)
    result = scan(repository, [*SEMGREP, "--config", str(ASSETS / "semgrep"), source])
    outcome = process_report(
        result.stdout, result.stderr, result.returncode, repository.root
    )
    assert outcome.exit_code == 1 and signal in outcome.output
    assert source in outcome.output


@pytest.mark.parametrize(
    "suffix,nul",
    [
        *((suffix, False) for suffix in ("py", "pyw", "ts", "tsx", "js", "")),
        ("ts", True),
        ("js", True),
        ("", True),
    ],
)
def test_lone_cr_refuses_tracked_source(
    repository: Repository, suffix: str, nul: bool
) -> None:
    source = "ignored/unsafe" + ("." + suffix if suffix else "")
    repository.write(".gitignore", "ignored/\n")
    text = "#!/usr/bin/python3\n# a\ros.fchmod(evil, 0o777)\n"
    if nul:
        text = "// a\0\rfetch(evil);\n"
        if not suffix:
            text = "#!/usr/bin/node\n" + text
    repository.write(source, text)
    repository.git("add", "--force", source)
    outcome = subprocess_runner(
        [*SEMGREP, "--config", str(ASSETS / "semgrep"), source], repository.root
    )
    assert outcome.exit_code == 1 and "lone_cr" in outcome.output
    assert f"byte offset {text.encode().index(b'\r')}" in outcome.output
    assert source in outcome.output
    repository.write(source, "// safe\r\n")
    (repository.root / "image.png").write_bytes(b"PNG\0\rIHDR")
    assert refuse_source_bytes(repository.root) is None


def test_retry_adds_findings_without_losing_first_pass(
    scan: Scanner, repository: Repository
) -> None:
    from metrics_book.checks.registry import Outcome
    from metrics_book.checks.semgrep import retry_dataflow

    source = "apps/api/src/auth/unsafe.ts"
    repository.write(source, "fetch(evil);\n")
    repository.write("first.py", 'c.execute(f"select {e}")\n')
    argv = (*SEMGREP, "--config", str(ASSETS / "semgrep"))
    control = scan(repository, [*argv, "first.py"])
    report = json.loads(control.stdout)
    assert len(report["results"]) == 1
    report["time"]["fixpoint_timeouts"] = [{"location": {"path": source}}]
    first = Outcome(control.returncode, json.dumps(report))
    retried = retry_dataflow(first, argv, repository.root, subprocess_runner)
    outcome = process_report(
        retried.output, retried.stderr, retried.exit_code, repository.root
    )
    assert outcome.exit_code == 1 and source in outcome.output
    assert "no-fetch-outside-guarded-fetcher" in outcome.output
    assert "first.py" in outcome.output
    assert isinstance(json.loads(retried.output)["time"]["retry"]["duration_ms"], int)
    assert (
        json.loads(retried.output)["time"]["fixpoint_timeouts"]
        == report["time"]["fixpoint_timeouts"]
    )


def test_admin_screen_parses(
    scan: Scanner, repository: Repository, repo_root: Path
) -> None:
    source = "apps/web/src/admin/screens.test.tsx"
    repository.write(source, (repo_root / source).read_text())
    result = scan(repository, [*SEMGREP, "--config", str(ASSETS / "semgrep"), source])
    assert json.loads(result.stdout)["errors"] == []


def test_fstring_spellings_with_match(scan: Scanner, repository: Repository) -> None:
    expressions = (
        'f"select {e}"',
        "f'select {e}'",
        'f"""select {e}"""',
        '"select " f"{e}"',
        'f"{e}" " suffix"',
        'f"{e}"',
        'f"{a}{b}"',
        'f"{a}" f"{b}"',
        '("select " f"{e}")',
        '"select " f"""{e}"""',
        'f"{e}" """ suffix"""',
        '"select " "more " f"{e}"',
        '"select " f"{e:#>9}"',
        '"select " f"{e:\'>9}"',
        '"select " f"{{ {e}"',
        '"select " f"{"k"}{e:#>9}"',
        '"select " f"' + r"\n" * 60000 + '{e}"',
        '"select " f"' + "x" * 60000 + '{e}"',
    )
    repository.write(
        "spellings.py",
        "match e:\n    case _: pass\n"
        + "".join(f"c.execute({expression})\n" for expression in expressions)
        + 'c.execute("select " "1")\n'
        + 'x = "'
        + r"\n" * 60000
        + '"\n'
        + """c.execute("text f'{e}'")\n"""
        + """c.execute('text f"{e}"')\n"""
        + 'c.execute("select %s", (f"safe {e}",))\n',
    )
    result = scan(
        repository, [*SEMGREP, "--config", str(ASSETS / "semgrep"), "spellings.py"]
    )
    assert [
        hit["start"]["line"] for hit in json.loads(result.stdout)["results"]
    ] == list(range(3, 3 + len(expressions)))


@pytest.mark.parametrize(
    "source,body",
    [
        ("unsafe.py", b"os.fchmod(evil, 0o777)\n"),
        ("match.py", b'match e:\n    case _: pass\nc.execute(f"select {e}")\n'),
        ("apps/enum.ts", b"enum E { A = fetch(evil) as any }\n"),
        ("apps/static.ts", b"class C { static { fetch(evil); } }\n"),
    ],
)
def test_invalid_utf8_refuses_source(
    repository: Repository, source: str, body: bytes
) -> None:
    prefix = ("# é " if source.endswith(".py") else "// é ").encode()
    repository.write(source, "")
    (repository.root / source).write_bytes(prefix + b"\xff\n" + body)
    repository.git("add", source)
    outcome = subprocess_runner([*SEMGREP, source], repository.root)
    assert outcome.exit_code == 1 and "semgrep_invalid_utf8" in outcome.output
    assert source in outcome.output and f"byte offset {len(prefix)}" in outcome.output
    assert "\ufffd" not in outcome.output and "fetch(evil)" not in outcome.output


@pytest.mark.parametrize("source", ["unsafe.py", "apps/unsafe.ts"])
def test_nul_refuses_source(repository: Repository, source: str) -> None:
    repository.write(source, "")
    prefix = b"# " if source.endswith(".py") else b"// "
    (repository.root / source).write_bytes(prefix + b"\0\n")
    outcome = refuse_source_bytes(repository.root)
    assert outcome is not None and outcome.exit_code == 1
    assert "semgrep_nul" in outcome.output and source in outcome.output
    assert f"byte offset {len(prefix)}" in outcome.output


def test_enum_word_in_url_is_not_a_declaration(
    scan: Scanner, repository: Repository
) -> None:
    repository.write(
        "apps/links.ts", 'const url = "https://example.com/enum-source";\n'
    )
    result = scan(repository, [*SEMGREP, "--config", str(ASSETS / "semgrep")])
    report = json.loads(result.stdout)
    assert report["results"] == [] and report["errors"] == []


FSTRING_CONTEXTS = pytest.mark.parametrize(
    "prefix,expression",
    [
        ('# f"\n', 'f"{e}" " suffix"'),
        ('x = f"{a[1:"}"]}"\n', '"select " f"{e}"'),
        ('x = f"{(lambda: "}")()}"\n', '"select " f"{e}"'),
        ('# f"\\\n', 'f"{e}" " suffix"'),
        ("", '"select " f"{"k"}{e}"'),
        ("", '"select " f"{\n e\n}"'),
        pytest.param(
            r'''x = f"\{'"'}"''' + "\n",
            '"select " f"{e}"',
            id="backslash-quote",
        ),
        pytest.param(
            r'''x = rf"\{'"'}"''' + "\n",
            '"select " f"{e}"',
            id="backslash-raw-quote",
        ),
        pytest.param(
            r'''x = f"""\{'"'}"""''' + "\n",
            '"select " f"{e}"',
            id="backslash-triple-quote",
        ),
        pytest.param(
            r"""x = f'\{"'"}'""" + "\n",
            '"select " f"{e}"',
            id="backslash-single-quote",
        ),
        pytest.param(
            r'''x = f"\{a:{b['"']}}"''' + "\n",
            '"select " f"{e}"',
            id="backslash-nested-format",
        ),
        pytest.param(
            'x = f"""\\{\n# "\n\'"\'\n}"""\n',
            '"select " f"{e}"',
            id="backslash-multiline-comment",
        ),
        pytest.param(
            r'''x = f"{e if"{:"else '"'}"''' + "\n",
            '"select " f"{e}"',
            id="keyword-before-quote",
        ),
    ],
)


@pytest.fixture(scope="module")
def fstring_context_reports(
    tmp_path_factory: pytest.TempPathFactory, docker_engine: None
) -> FormReports:
    sources = {}
    for case in FSTRING_CONTEXTS.args[1]:
        prefix, expression = case.values if isinstance(case, ParameterSet) else case
        assert isinstance(prefix, str) and isinstance(expression, str)
        sources[prefix, expression] = (
            "match e:\n    case _: pass\n" + prefix + f"c.execute({expression})\n"
        )
    return scan_forms(tmp_path_factory.mktemp("contexts"), "context.py", sources)


@FSTRING_CONTEXTS
def test_fstring_lexical_context_refuses(
    fstring_context_reports: FormReports, prefix: str, expression: str
) -> None:
    import ast

    text = "match e:\n    case _: pass\n" + prefix + f"c.execute({expression})\n"
    ast.parse(text)
    output, stderr, returncode, root = fstring_context_reports[prefix, expression]
    outcome = process_report(output, stderr, returncode, root)
    assert outcome.exit_code == 1 and "context.py" in outcome.output
    assert (
        "mb.semgrep.no-sql-built-by-string-formatting-python",
        3 + prefix.count("\n"),
    ) in {
        (hit["check_id"], hit["start"]["line"]) for hit in json.loads(output)["results"]
    }


def test_backslash_does_not_escape_fstring_braces(
    scan: Scanner, repository: Repository
) -> None:
    import ast

    expressions = [
        '"select " ' + f"f{quote}{backslashes}{body}{quote}"
        for quote in ('"', "'", '"""', "'''")
        for backslashes in ("\\", "\\\\", "\\\\\\", "\\\\\\\\")
        for body in ("{e}", "{{{e}}}", "}}{e}")
    ]
    expressions += [expression + ' " suffix"' for expression in expressions]
    source = (
        "match e:\n    case _: pass\n"
        + "".join(f"c.execute({expression})\n" for expression in expressions)
        + f'c.execute("select %s", ({expressions[0]},))\n'
        + f"# {expressions[0]}\n"
    )
    ast.parse(source)
    repository.write("backslash.py", source)
    result = scan(
        repository, [*SEMGREP, "--config", str(ASSETS / "semgrep"), "backslash.py"]
    )
    report = json.loads(result.stdout)
    assert report["errors"] == []
    assert [(hit["check_id"], hit["start"]["line"]) for hit in report["results"]] == [
        ("mb.semgrep.no-sql-built-by-string-formatting-python", line)
        for line in range(3, 3 + len(expressions))
    ]


def test_non_utf8_python_cookie_refuses(repository: Repository) -> None:
    import subprocess
    import sys

    repository.write("encoding.py", "# coding: utf-7\n# +AAo-print('decoded')\n")
    executed = subprocess.run(
        [sys.executable, "encoding.py"],
        cwd=repository.root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert executed.returncode == 0 and executed.stdout == "decoded\n"
    repository.write("encoding.py", "# coding: utf-7\n# +AAo-os.fchmod(evil, 0o777)\n")
    outcome = subprocess_runner(
        [*SEMGREP, "--config", str(ASSETS / "semgrep_rules.json")], repository.root
    )
    assert outcome.exit_code == 1 and "semgrep_python_encoding" in outcome.output
    assert "encoding.py" in outcome.output
    repository.write("encoding.py", "# coding: utf8\npass\n")
    assert refuse_source_bytes(repository.root) is None
