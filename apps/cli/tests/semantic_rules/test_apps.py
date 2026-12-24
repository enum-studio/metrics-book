"""The rules on the `_meta.yaml` files under a root's apps/, one small root each. A
failing case holds exactly the one problem it names. An app entry is written as
`app()` does: its key on line 2, its keys on the lines after it."""

from collections.abc import Mapping
from pathlib import Path

import pytest

from metrics_book.checks.findings import split_findings
from metrics_book.checks.registry import checks_for
from metrics_book.semantic_rules import __main__ as semantic_main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.apps import ReportHead, check_apps

from .semantic_rules_support import project_root, write_files

SEMANTIC = Path("semantic")
APPS = SEMANTIC / "apps"
META = "semantic/apps/_meta.yaml"
HTML = '<html><head><meta name="description" content="Home."></head></html>\n'
APP_HOME = "semantic/apps/home.html"
HOME = 'apps["home.html"]'


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    project_root(tmp_path)


def app(
    key: str = "home.html",
    audience: str | None = "[viewer]",
    owner: str | None = "data@example.com",
    extra: str = "",
) -> str:
    """One entry of an `apps` mapping: the key, then the keys left in, then extra."""
    keys = {"audience": audience, "owner": owner}
    lines = [f"    {name}: {value}\n" for name, value in keys.items() if value]
    return f"  {key}:\n{''.join(lines)}{extra}"


def problems(files: Mapping[str, str], root: Path = SEMANTIC) -> list[str]:
    write_files(root / "apps", files)
    found = check_apps(root, read_repo(root))
    assert all(
        p.code and p.field and p.rule and p.suggestion and p.rule != p.suggestion
        for p in found
    )
    return [str(problem) for problem in found]


def test_a_root_with_no_apps_has_no_problem() -> None:
    SEMANTIC.mkdir()

    assert [str(p) for p in check_apps(SEMANTIC, read_repo(SEMANTIC))] == []


def test_external_report_scripts_need_integrity() -> None:
    files = {
        "_meta.yaml": f"apps:\n{app()}",
        "home.html": HTML + '<script src="https://cdn.jsdelivr.net/a.js"></script>',
    }
    assert any("integrity" in problem for problem in problems(files))
    files["home.html"] = (
        HTML + '<script src="https://cdn.jsdelivr.net/a.js" '
        'integrity="sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"></script>'
    )
    assert problems(files) == []


def test_every_app_listed_by_the_nearest_meta_has_no_problem() -> None:
    full = "    name: Home\n    icon: home\n    tags: [a]\n    endorsed: true\n"
    files = {
        "_meta.yaml": (
            "folders:\n  executive: {name: Executive, icon: chart, order: 1, "
            "tags: [sales], description: Sales reports}\n"
            "redirects:\n  old.html: home.html\n"
            f"apps:\n{app(extra=full)}{app('plain/chart.html')}"
        ),
        "home.html": HTML,
        "plain/chart.html": HTML,
        "executive/_meta.yaml": f"apps:\n{app('flash.html')}{app('deep/profit.html')}",
        "executive/flash.html": HTML,
        "executive/deep/profit.html": HTML,
    }

    assert problems(files) == []


def test_a_meta_with_no_section_lists_nothing() -> None:
    assert problems({"_meta.yaml": "{}\n"}) == []


def listed(entry: str) -> dict[str, str]:
    return {"_meta.yaml": f"apps:\n{entry}", "home.html": HTML}


NO_META = "is in no _meta.yaml: add the app to one in its folder or above, up to "
NO_META += "semantic/apps"
UNLISTED = f"is not listed in {META}, the nearest _meta.yaml above it"
NEAREST = "semantic/apps/executive/_meta.yaml"
LISTED_THERE = f"is listed here, but the nearest _meta.yaml above it is {NEAREST}"
INSIDE = "a key is a path inside this folder"
NOT_HTML = "is not an .html file in semantic/apps"
ROLE = "a role is named in snake_case, like finance_viewer"
EMAIL = "an owner is an email address, like data@example.com"

CASES: list[tuple[dict[str, str], list[str]]] = [
    ({"_meta.yaml": ""}, [f"{META}:1: must be a mapping"]),
    ({"_meta.yaml": "- apps\n"}, [f"{META}:1: must be a mapping"]),
    (
        {"_meta.yaml": "apps: a: b\n"},
        [f"{META}:1: is not valid YAML: mapping values are not allowed here"],
    ),
    (
        {"_meta.yaml": "apps: {}\npages: {}\n"},
        [f"{META}:2: pages: unknown key"],
    ),
    (
        {"_meta.yaml": "folders: [a]\n"},
        [f"{META}:1: folders: must be a mapping"],
    ),
    (
        {"_meta.yaml": "redirects:\n"},
        [f"{META}:1: redirects: must be a mapping"],
    ),
    (
        {"_meta.yaml": "folders:\n  ../up: {}\n"},
        [f"{META}:2: folders: {INSIDE}"],
    ),
    (
        {"_meta.yaml": "redirects:\n  /old.html: home.html\n"},
        [f"{META}:2: redirects: {INSIDE}"],
    ),
    (
        {"_meta.yaml": "apps:\n" + app("../home.html")},
        [f"{META}:2: apps key ../home.html {NOT_HTML}"],
    ),
    (
        {"_meta.yaml": "apps:\n" + app("ghost.html")},
        [f"{META}:2: apps key ghost.html {NOT_HTML}"],
    ),
    (
        {"_meta.yaml": "apps:\n" + app("notes.txt"), "notes.txt": "x"},
        [f"{META}:2: apps key notes.txt {NOT_HTML}"],
    ),
    ({"_meta.yaml": "folders: {}\n", "home.html": HTML}, [f"{APP_HOME}:1: {UNLISTED}"]),
    ({"home.html": HTML}, [f"{APP_HOME}:1: {NO_META}"]),
    (
        {
            "_meta.yaml": "apps:\n" + app("executive/flash.html"),
            "executive/_meta.yaml": "apps:\n" + app("flash.html"),
            "executive/flash.html": HTML,
        },
        [f"{META}:2: apps key executive/flash.html {LISTED_THERE}; list it there only"],
    ),
    (
        listed("  home.html: ~\n"),
        [f"{META}:2: {HOME}: must be a mapping"],
    ),
    (
        listed(app(audience=None)),
        [f"{META}:2: {HOME}: 'audience' is a required property"],
    ),
    (
        listed(app(audience="[]")),
        [f"{META}:3: {HOME}.audience: must not be empty"],
    ),
    (
        listed(app(audience="viewer")),
        [f"{META}:3: {HOME}.audience: must be a list"],
    ),
    (
        listed(app(audience="[viewer, Admin]")),
        [f"{META}:3: {HOME}.audience[1]: {ROLE}"],
    ),
    (
        listed(app(audience="[viewer, 7]")),
        [f"{META}:3: {HOME}.audience[1]: must be text"],
    ),
    (listed(app(owner=None)), [f"{META}:2: {HOME}: 'owner' is a required property"]),
    (listed(app(owner="data")), [f"{META}:4: {HOME}.owner: {EMAIL}"]),
    (
        listed(app(extra="    color: red\n")),
        [f"{META}:5: {HOME}.color: unknown key"],
    ),
]


@pytest.mark.parametrize(("files", "expected"), CASES)
def test_a_meta_that_breaks_a_rule_says_which_line(
    files: dict[str, str], expected: list[str]
) -> None:
    assert problems(files) == expected


CORE = Path("templates/ecommerce/semantic")
CORE_META = "templates/ecommerce/semantic/apps/_meta.yaml"
CORE_NESTED = "templates/ecommerce/semantic/apps/executive/_meta.yaml"
NEEDS = "needs template: ecommerce@3"


def test_a_core_template_app_needs_the_templates_id_and_version() -> None:
    (CORE.parent).mkdir(parents=True)
    (CORE.parent / "template.yml").write_text(
        "id: ecommerce\nversion: 3\ndescription: x\nparts: []\n"
    )
    ok = app(extra="    template: ecommerce@3\n")
    files = {
        "_meta.yaml": f"apps:\n{ok}",
        "home.html": HTML,
        "executive/_meta.yaml": f"apps:\n{app('flash.html')}",
        "executive/flash.html": HTML,
    }

    assert problems(files, CORE) == [f"{CORE_NESTED}:2: app flash.html: {NEEDS}"]

    behind = app(extra="    template: ecommerce@2\n")
    assert problems({**files, "_meta.yaml": f"apps:\n{behind}"}, CORE) == [
        f"{CORE_META}:5: app home.html: {NEEDS}",
        f"{CORE_NESTED}:2: app flash.html: {NEEDS}",
    ]


def test_a_project_template_app_takes_its_version_from_the_lock() -> None:
    Path("templates.lock.yml").write_text(
        "templates:\n  ecommerce:\n    version: 2\n    files: {}\n"
    )
    files = {
        "templates/ecommerce/_meta.yaml": f"apps:\n{app()}",
        "templates/ecommerce/home.html": HTML,
        "templates/ecommerce/executive/_meta.yaml": f"apps:\n{app('flash.html')}",
        "templates/ecommerce/executive/flash.html": HTML,
        "templates/other/_meta.yaml": f"apps:\n{app()}",
        "templates/other/home.html": HTML,
        "_meta.yaml": f"apps:\n{app()}",
        "home.html": HTML,
    }
    needs = "needs template: ecommerce@2"

    assert problems(files) == [
        f"semantic/apps/templates/ecommerce/_meta.yaml:2: app home.html: {needs}",
        "semantic/apps/templates/ecommerce/executive/_meta.yaml:2: "
        f"app flash.html: {needs}",
    ]


def test_a_changed_report_or_meta_under_a_roots_apps_calls_for_the_check() -> None:
    Path("stack.yml").unlink()
    write_files(Path("templates/ecommerce"), {"template.yml": ""})
    apps = "templates/ecommerce/semantic/apps"

    def names(path: str) -> set[str]:
        return {check.name for check in checks_for([Path(path)], all=False)}

    for changed in ("home.html", "_meta.yaml", "executive/_meta.yaml", "a/b.html"):
        assert "semantic_rules" in names(f"{apps}/{changed}")
    # Nothing else under apps/ is read by the rules, a .gitkeep among it.
    for other in ("chart.js", ".gitkeep", "meta.yaml"):
        assert "semantic_rules" not in names(f"{apps}/{other}")
    assert "semantic_rules" not in names("templates/ecommerce/apps/home.html")


def test_the_rules_run_on_the_root_of_a_changed_html_file(
    capsys: pytest.CaptureFixture[str],
) -> None:
    write_files(APPS, {"home.html": HTML})

    assert semantic_main.main([f"{APPS}/home.html"]) == 1
    findings, rest = split_findings(capsys.readouterr().out)
    assert not rest
    assert [(f["file"], f["line"], f["what"]) for f in findings] == [
        (f"{APPS}/home.html", 1, NO_META)
    ]


@pytest.mark.parametrize(
    "html",
    [
        "<html></html>",
        '<head></head><meta name="description" content="Outside">',
        '<head><meta name="description"></head>',
        '<head><meta name="description" content="  "></head>',
        '<!-- <meta name="description" content="Comment"> -->',
        '<body><meta name="description" content="Body"></body>',
    ],
)
def test_report_needs_a_head_description(html: str) -> None:
    write_files(APPS, {**listed(app()), "home.html": html})
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert len(found) == 1
    assert found[0].code == "report.no_description"
    assert found[0].field == "description"
    assert found[0].suggestion


@pytest.mark.parametrize(
    "image",
    [
        "javascript:alert(1)",
        "data:image/png;base64,AA==",
        "http://example.com/a.png",
        "//example.com/a.png",
        "/a.png",
        "",
        "https:",
        "https://[invalid",
        "https://exa mple.com/x.png",
        "https://example.com:99999/x.png",
        "https://%zz/x.png",
        "https://256.1.1.1/x.png",
    ],
)
def test_report_images_require_https(image: str) -> None:
    html = HTML.replace(
        "</head>", f'<meta property="og:image" content="{image}"></head>'
    )
    write_files(APPS, {**listed(app()), "home.html": html})
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert len(found) == 1
    refusal = found[0]
    assert refusal.code == "report.invalid_og_image"
    assert refusal.field == "og_image" and refusal.value == image
    assert refusal.rule == "Report images use absolute HTTPS URLs"
    assert refusal.suggestion == "Use an absolute HTTPS URL on the Metrics Book origin"
    Path(APP_HOME).write_text(
        HTML.replace(
            "</head>",
            '<meta property="og:image" content="https://remote.example/a.png"></head>',
        )
    )
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []


def test_report_head_normalizes_metadata_names() -> None:
    assert ReportHead(
        '<head><meta NAME="DESCRIPTION" content="Sales.">'
        '<meta property="OG:IMAGE" content="https://example.com/a.png">'
        "</head>"
    ).values == {
        "description": "Sales.",
        "og:image": "https://example.com/a.png",
    }


def test_non_utf8_report_reaches_the_description_refusal() -> None:
    write_files(APPS, listed(app()))
    Path(APP_HOME).write_bytes(b"\xff<html></html>")
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert [problem.code for problem in found] == ["report.no_description"]


def test_icon_refusal_offers_a_valid_lucide_name() -> None:
    write_files(APPS, listed(app(extra="    icon: Chart_Up\n")))
    (refusal,) = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert refusal.code == "report.invalid_icon"
    assert refusal.field == "apps.home.html.icon" and refusal.value == "Chart_Up"
    assert "lowercase lucide name" in refusal.what
    assert refusal.rule == "an icon is a lowercase lucide name, like chart-line"
    assert refusal.suggestion == "Use icon: chart-line"
    valid = app(extra="    icon: chart-line\n")
    Path(META).write_text(f"apps:\n{valid}")
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []


@pytest.mark.parametrize(
    "markup,code",
    [
        (
            '<script src="https://cdn.example/a.js" integrity="x"></script>',
            "report.script_integrity",
        ),
        (
            '<script src="https://cdn.example/a.js" integrity="md5-AAAA"></script>',
            "report.script_integrity",
        ),
        (
            '<script src="https://cdn.example/a.js" integrity="   "></script>',
            "report.script_integrity",
        ),
        (
            '<script src="https://cdn.example/a.js" src=""></script>',
            "report.script_integrity",
        ),
        (
            '<script src="https://cdn.example/a.js" integrity="" '
            'integrity="sha384-' + "A" * 64 + '"></script>',
            "report.script_integrity",
        ),
        (
            '<svg><script href="https://cdn.example/script.js"></script></svg>',
            "report.script_integrity",
        ),
        (
            '<svg><script xlink:href="https://cdn.example/script.js"></script></svg>',
            "report.script_integrity",
        ),
        (
            '<!--><script src="https://cdn.example/a.js"></script><!-- -->',
            "report.ambiguous_comment",
        ),
        (
            '<!---><script src="https://cdn.example/a.js"></script><!-- -->',
            "report.ambiguous_comment",
        ),
        (
            '<script src="https://cdn.example/a.js" integrity="sha384-AAAA"></script>',
            "report.script_integrity",
        ),
    ],
)
def test_report_markup_refuses_unpinned_scripts(markup: str, code: str) -> None:
    write_files(APPS, {**listed(app()), "home.html": HTML + markup})
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert code in {problem.code for problem in found}
    assert all(problem.suggestion for problem in found)


@pytest.mark.parametrize(
    "algorithm,size", [("sha256", 32), ("sha384", 48), ("sha512", 64)]
)
def test_report_markup_accepts_supported_integrity(algorithm: str, size: int) -> None:
    import base64

    token = algorithm + "-" + base64.b64encode(bytes(size)).decode()
    markup = (
        f'<svg><script href="https://cdn.example/a.js" '
        f'integrity="{token}"></script></svg>'
    )
    write_files(APPS, {**listed(app()), "home.html": HTML + markup})
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []


PIN = "sha384-" + "A" * 64
SCRIPT = '<script src="https://cdn.example/a.js"></script>'


@pytest.mark.parametrize("space", ["\u00a0", "\u2003", "\u001c", "\u0085", "&#160;"])
@pytest.mark.parametrize("first", [True, False])
def test_integrity_uses_only_browser_whitespace(space: str, first: bool) -> None:
    value = f"junk{space}{PIN}" if first else f"{PIN}{space}junk"
    markup = SCRIPT.replace("><", f' integrity="{value}"><')
    write_files(APPS, {**listed(app()), "home.html": HTML + markup})
    assert "report.script_integrity" in {
        p.code for p in check_apps(SEMANTIC, read_repo(SEMANTIC))
    }


@pytest.mark.parametrize("space", [" ", "\t", "\n", "\f", "\r"])
@pytest.mark.parametrize("first", [True, False])
def test_integrity_accepts_ascii_separated_tokens(space: str, first: bool) -> None:
    value = f"junk{space}{PIN}" if first else f"{PIN}{space}junk"
    markup = SCRIPT.replace("><", f' integrity="{value}"><')
    write_files(APPS, {**listed(app()), "home.html": HTML + markup})
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []


@pytest.mark.parametrize(
    "markup,code",
    [
        ("<noscript><!--</noscript>" + SCRIPT + "-->", "report.script_integrity"),
        ("<![CDATA[>" + SCRIPT + "]]>", "report.ambiguous_comment"),
        ("<![CDATA[>" + SCRIPT, "report.ambiguous_comment"),
        (
            '<iframe srcdoc="' + SCRIPT.replace('"', "&quot;") + '"></iframe>',
            "report.script_integrity",
        ),
        (
            '<iframe srcdoc="&lt;![CDATA[&gt;'
            + SCRIPT.replace('"', "&quot;")
            + '"></iframe>',
            "report.ambiguous_comment",
        ),
    ],
)
def test_nested_and_browser_parsed_report_markup(markup: str, code: str) -> None:
    write_files(APPS, {**listed(app()), "home.html": HTML + markup})
    assert code in {p.code for p in check_apps(SEMANTIC, read_repo(SEMANTIC))}


def test_srcdoc_recursion_is_bounded_and_does_not_replace_report_metadata() -> None:
    from html import escape

    nested = '<head><meta name="description" content="Nested"></head>'
    for _ in range(10):
        nested = f'<iframe srcdoc="{escape(nested, quote=True)}"></iframe>'
    write_files(APPS, {**listed(app()), "home.html": HTML + nested})
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert [p.code for p in found] == ["report.srcdoc_depth"]
    assert ReportHead(HTML + nested).values["description"] == "Home."


def test_the_template_ships_pages_instead_of_html_reports() -> None:
    root = Path(__file__).resolve().parents[4] / "templates/ecommerce/semantic"
    assert not list((root / "apps").rglob("*.html"))
    assert list((root.parent / "pages").rglob("*.yml"))


def test_inline_module_import_is_outside_the_markup_pin_check() -> None:
    markup = '<script type="module">import "https://cdn.example/a.js"</script>'
    write_files(APPS, {**listed(app()), "home.html": HTML + markup})
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []


def test_a_report_declares_only_the_projects_actions_and_entity_pages() -> None:
    write_files(
        Path("."),
        {
            "actions/log_note.yml": "label: Log note\n",
            "pages/stores/[store].yml": "page: Store\n",
            "pages/stores/overview.yml": "page: Stores\n",
            "pages/people/[member].yml": "page: Member\n",
        },
    )
    declared = (
        "    actions: [log_note]\n"
        "    link: stores/[store]\n"
        "    links: [people/[member]]\n"
    )
    assert (
        problems(
            listed(
                app(extra=declared.replace("[people/[member]]", '["people/[member]"]'))
            )
        )
        == []
    )

    wrong = (
        "    actions: [log_note, remove_all]\n"
        "    link: stores/overview\n"
        '    links: ["people/[member]", "https://example.com/[x]"]\n'
    )
    write_files(APPS, listed(app(extra=wrong)))
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert [(problem.code, problem.value) for problem in found] == [
        ("report.unknown_action", "remove_all"),
        ("report.unknown_page", "stores/overview"),
        ("report.unknown_page", "https://example.com/[x]"),
    ]
    assert found[0].suggestion == "log_note"
    assert found[1].suggestion == "stores/[store]"


def test_a_report_offers_no_action_of_an_app() -> None:
    write_files(
        Path("."),
        {
            "actions/log_note.yml": "label: Log note\n",
            "actions/approve_order.yml": (
                "target: {app: purchasing, operation: approve_order}\n"
            ),
        },
    )
    write_files(APPS, listed(app(extra="    actions: [log_note]\n")))
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []
    write_files(APPS, listed(app(extra="    actions: [log_note, approve_order]\n")))
    (problem,) = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert (problem.code, problem.value) == ("pages.app_action", "approve_order")
    assert "a report cannot offer" in problem.rule
    assert "Remove approve_order from actions" in problem.suggestion
    assert "a page's table whose rows are the operation's entity" in problem.suggestion


def test_a_report_opens_no_entry_of_an_app_from_a_row() -> None:
    write_files(APPS, listed(app(extra="    open: {app: purchasing, name: partner}\n")))
    (problem,) = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert (problem.code, problem.value) == ("pages.app_open", "purchasing")
    assert "a report cannot open" in problem.rule
    assert "Remove open" in problem.suggestion


def test_the_word_open_as_a_value_hides_no_other_problem() -> None:
    write_files(APPS, listed(app(extra="    visibility: open\n")))
    (problem,) = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert problem.value == "open"
    assert problem.field.endswith(".visibility")


def test_a_report_reads_record_types_on_an_entity_or_a_metric_but_not_targets() -> None:
    write_files(
        Path("."),
        {
            "records/note.yml": "entity: dim.id\n",
            "records/budget.yml": "attach: {metrics: any, date: period}\n",
            "records/annotation.yml": (
                "attach: {metrics: any, date: range, narrow_by: []}\n"
            ),
        },
    )
    write_files(APPS, listed(app(extra="    records: [note, annotation]\n")))
    assert check_apps(SEMANTIC, read_repo(SEMANTIC)) == []

    # A period type holds targets, which a list does not answer.
    write_files(APPS, listed(app(extra="    records: [budget, notes]\n")))
    found = check_apps(SEMANTIC, read_repo(SEMANTIC))
    assert [(problem.code, problem.value) for problem in found] == [
        ("report.unknown_record_type", "budget"),
        ("report.unknown_record_type", "notes"),
    ]
    assert found[1].suggestion == "note"


@pytest.mark.parametrize(
    "extra",
    [
        "    records: note\n",
        "    records: []\n",
        "    actions: log_note\n",
        "    actions: []\n",
        '    actions: ["../x"]\n',
        "    link: [a]\n",
        "    links: stores/[store]\n",
    ],
)
def test_a_reports_declarations_have_one_shape(extra: str) -> None:
    write_files(APPS, listed(app(extra=extra)))
    assert check_apps(SEMANTIC, read_repo(SEMANTIC))
