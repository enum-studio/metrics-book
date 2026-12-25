"""Every command refuses the same way: one JSON document with the refusal's code,
field, value, rule and suggestion, and an exit code of 1 (refused) or 2 (used
wrongly). Nothing a command does asks a question."""

import ast
import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app

SOURCE = Path(__file__).parents[2] / "src/metrics_book"
NOT_A_PROJECT = "project.unusable"
NOT_A_REPOSITORY = "repository.not_found"

# argv, exit code, code. Run in a folder that is no repository and no project.
REFUSALS = [
    (
        "host-metrics install --project-name Bad! --textfiles /tmp",
        1,
        "host_metrics.project_invalid",
    ),
    ("host-metrics remove --project-name Bad!", 1, "host_metrics.project_invalid"),
    ("sizing show --host-memory 4g --host-cpus 4", 1, "sizing.host_too_small"),
    (
        "sizing apply --to sized.env --host-memory 4g --host-cpus 4",
        1,
        "sizing.host_too_small",
    ),
    (
        "sizing set POSTGRES_PASSWORD x --env-file stack.env",
        2,
        "sizing.setting_unknown",
    ),
    (
        "sizing unset POSTGRES_PASSWORD --env-file stack.env",
        2,
        "sizing.setting_unknown",
    ),
    ("agents eval --task discount_share", 1, "usage.conflict"),
    ("check", 2, NOT_A_REPOSITORY),
    ("fmt", 2, NOT_A_REPOSITORY),
    ("skills sync", 2, NOT_A_REPOSITORY),
    ("build", 2, NOT_A_PROJECT),
    ("budgets owners total_net_sales_excl_vat", 2, NOT_A_PROJECT),
    ("blocks list --unknown", 2, "usage"),
    ("actions list", 2, NOT_A_PROJECT),
    ("actions show", 2, "usage"),
    ("actions options add_note kind", 2, NOT_A_PROJECT),
    ("actions status", 2, "usage"),
    ("actions continue", 2, "usage"),
    ("actions sent --limit 0", 2, "usage"),
    ("actions test create_task", 2, NOT_A_PROJECT),
    ("actions can refund --role support", 2, NOT_A_PROJECT),
    ("actions can refund", 2, "usage"),
    ("page export missing", 2, "usage"),
    ("actions run missing --hide", 2, "usage"),
    ("alerts test missing", 2, "usage"),
    ("alerts preview", 2, "usage"),
    ("page add overview --title Overview", 2, NOT_A_PROJECT),
    ("page list", 2, NOT_A_PROJECT),
    ("styles", 2, NOT_A_PROJECT),
    ("layouts", 2, NOT_A_PROJECT),
    ("layouts show standard", 2, NOT_A_PROJECT),
    ("layouts new compact --extends standard", 2, NOT_A_PROJECT),
    ("metric columns", 2, NOT_A_PROJECT),
    ("packages lock", 2, NOT_A_PROJECT),
    ("connections test crm", 2, NOT_A_PROJECT),
    ("apps list", 2, NOT_A_PROJECT),
    ("apps show purchasing", 2, NOT_A_PROJECT),
    ("apps new purchasing", 2, NOT_A_PROJECT),
    ("apps feed purchasing", 2, NOT_A_PROJECT),
    ("apps verify purchasing", 2, NOT_A_PROJECT),
    ("apps try purchasing", 2, NOT_A_PROJECT),
    ("apps preview purchasing", 2, NOT_A_PROJECT),
    ("assistants try purchasing", 2, NOT_A_PROJECT),
    ("python-packages-lock", 2, NOT_A_PROJECT),
    ("upgrade 9.8.7", 2, NOT_A_PROJECT),
    ("dev up", 2, NOT_A_PROJECT),
    ("dev down", 2, NOT_A_PROJECT),
    ("dev reset", 2, NOT_A_PROJECT),
    ("dev logs api", 2, NOT_A_PROJECT),
    ("dev run chain", 2, NOT_A_PROJECT),
    ("dev clean --checkouts missing", 1, "dev.refused"),
    ("init . --name Acme", 1, "init.name_invalid"),
    ("templates show nosuch", 1, "template.unknown"),
    ("templates guide nosuch", 1, "template.unknown"),
    ("help nosuch", 2, "usage.unknown_help_topic"),
    ("templates install ecommerce", 2, NOT_A_PROJECT),
    ("templates remove ecommerce", 2, NOT_A_PROJECT),
    ("templates copy ecommerce cohort", 2, NOT_A_PROJECT),
    ("templates look ecommerce", 2, NOT_A_PROJECT),
    ("marts build --out marts", 2, NOT_A_PROJECT),
    ("marts layout missing", 2, "marts.not_found"),
    ("marts compare missing other", 2, "marts.not_found"),
    ("conventions show", 2, NOT_A_PROJECT),
    ("conventions apply", 2, NOT_A_PROJECT),
    ("conventions reset", 2, NOT_A_PROJECT),
    ("tags", 2, NOT_A_PROJECT),
    ("tags list", 2, NOT_A_PROJECT),
    ("tags show pii", 2, NOT_A_PROJECT),
    ("tags apply pii shop.customers.email", 2, NOT_A_PROJECT),
    ("tags candidates pii", 2, NOT_A_PROJECT),
    ("book coverage", 2, NOT_A_PROJECT),
    ("quality --local", 2, NOT_A_PROJECT),
    ("domains", 2, NOT_A_PROJECT),
    ("domains show people", 2, NOT_A_PROJECT),
    ("domains sync", 2, NOT_A_PROJECT),
    ("access policies sync", 2, NOT_A_PROJECT),
    ("access policies new refund", 2, NOT_A_PROJECT),
    ("shell ui off", 2, NOT_A_PROJECT),
    ("shell sections off catalog", 2, NOT_A_PROJECT),
    ("shell sections on catalog", 2, NOT_A_PROJECT),
    ("shell links set metric --none", 2, NOT_A_PROJECT),
    ("shell links unset metric", 2, NOT_A_PROJECT),
    ("shell parts", 2, NOT_A_PROJECT),
    ("shell preview", 2, NOT_A_PROJECT),
    ("shell template new tabs", 2, NOT_A_PROJECT),
    ("shell template copy side", 2, NOT_A_PROJECT),
    ("labels show shopify", 2, NOT_A_PROJECT),
    ("labels apply shopify page:sales", 2, NOT_A_PROJECT),
    ("labels remove shopify page:sales", 2, NOT_A_PROJECT),
    ("brand show", 2, NOT_A_PROJECT),
    ("kit components", 2, NOT_A_PROJECT),
    ("brand check", 2, NOT_A_PROJECT),
    ("kit check", 2, NOT_A_PROJECT),
    ("kit preview management/overview", 2, NOT_A_PROJECT),
    ("brand apply brand.yml", 2, NOT_A_PROJECT),
    ("brand name Acme", 2, NOT_A_PROJECT),
    ("brand logo logo.svg", 2, NOT_A_PROJECT),
    ("brand mark mark.svg", 2, NOT_A_PROJECT),
    ("brand accent #0b6e4f", 2, NOT_A_PROJECT),
    ("brand theme #0b6e4f", 2, NOT_A_PROJECT),
    ("brand palette harbor", 2, NOT_A_PROJECT),
    ("brand font ibm-plex-sans", 2, NOT_A_PROJECT),
    ("brand locale da-DK", 2, NOT_A_PROJECT),
    ("brand reset", 2, NOT_A_PROJECT),
    ("brand preview --png out", 2, NOT_A_PROJECT),
    ("secrets init", 2, NOT_A_PROJECT),
    ("secrets list", 2, NOT_A_PROJECT),
    ("secrets check", 2, NOT_A_PROJECT),
    ("secrets start --container anfra", 2, NOT_A_PROJECT),
    ("secrets remove SOME_NAME --container jobs", 2, NOT_A_PROJECT),
    ("secrets show SOME_NAME", 2, NOT_A_PROJECT),
    ("secrets set SOME_NAME", 2, NOT_A_PROJECT),
    ("secrets copy SOME_NAME", 2, NOT_A_PROJECT),
    ("secrets run --only SOME_NAME true", 2, NOT_A_PROJECT),
    ("secrets generate --missing", 2, NOT_A_PROJECT),
    ("secrets provision --host-env /tmp/x.env", 2, NOT_A_PROJECT),
]
REFUSALS += [
    (
        "warehouse set-resources --from missing.json --expect-revision 0",
        1,
        "filesystem.error",
    ),
    (
        "curation teams edit missing --from missing.json --expect-revision 0",
        1,
        "filesystem.error",
    ),
    ("access bootstrap --email first@example.com --provider oidc", 2, NOT_A_PROJECT),
    (
        "access recover-admin --email first@example.com "
        "--provider oidc --reason recovery",
        2,
        NOT_A_PROJECT,
    ),
]

REMOTE_ARGV = {
    "goals show": "goals show",
    "alerts set": "alerts set shop.sales --team finance --label Sales --below 38",
    "alerts reset": "alerts reset 11111111-1111-4111-8111-111111111111",
    "alerts mute": "alerts mute 11111111-1111-4111-8111-111111111111",
    "alerts unmute": "alerts unmute 11111111-1111-4111-8111-111111111111",
    "alerts history": (
        "alerts history 11111111-1111-4111-8111-111111111111 --team finance"
    ),
    "curation alert-editors list": "curation alert-editors list",
    "curation alert-editors set": (
        "curation alert-editors set finance --clear --expect-revision 0"
    ),
    "ask limits show": "ask limits show",
    "ask limits set": "ask limits set --project-month 25",
    "warehouse resources": "warehouse resources",
    "warehouse reset-resources": "warehouse reset-resources --expect-revision 0",
    "alerts recipients": "alerts recipients",
    "alerts list": "alerts list",
    "alerts create": "alerts create shop.sales --label test --above 1",
    "alerts remove": "alerts remove 00000000-0000-4000-8000-000000000001",
    "page export": "page export missing --markdown --out page.md",
    "pages plan": "pages plan missing",
    "actions show": "actions show add_note",
    "actions sent": "actions sent",
    "actions status": "actions status 00000000-0000-4000-8000-000000000001",
    "actions continue": "actions continue 00000000-0000-4000-8000-000000000001",
    "notifications settings": "notifications settings",
    "notifications set": "notifications set --channel inbox",
    "inbox": "inbox",
    "inbox read-all": "inbox read-all",
    "inbox read": "inbox read 00000000-0000-4000-8000-000000000001",
    "owners list": "owners list missing.metric",
    "owners set": "owners set missing.metric person@example.com",
    "owners unset": "owners unset missing.metric",
    "follow": "follow missing.metric",
    "unfollow": "unfollow missing.metric",
    "follows": "follows",
    "access title": "access title person@example.com Lead",
    "saved": "saved",
    "saved space": "saved space",
    "saved add": "saved add metric missing.metric",
    "saved move": "saved move metric missing.metric --folder Archive",
    "saved remove": "saved remove metric missing.metric",
    "saved pin": "saved pin metric missing.metric",
    "saved unpin": "saved unpin metric missing.metric",
    "saved folder create": "saved folder create Archive",
    "saved folder rename": "saved folder rename Archive Old",
    "saved folder move": "saved folder move Archive --parent /",
    "saved folder delete": "saved folder delete Archive",
    "saved folder restore": 'saved folder restore {"folder":{"name":"A"}}',
    "questions": "questions --for-me",
    "questions show": "questions show 6a1d3c52-0000-4000-8000-000000000001",
    "questions ask": "questions ask metric:missing.metric --title Why",
    "questions answer": (
        "questions answer 6a1d3c52-0000-4000-8000-000000000001 --body Yes"
    ),
    "questions verify": "questions verify 7b2e4d63-0000-4000-8000-000000000002",
    "questions unverify": "questions unverify 7b2e4d63-0000-4000-8000-000000000002",
    "questions docs": "questions docs 6a1d3c52-0000-4000-8000-000000000001 --request",
    "questions answers": "questions answers metric:missing.metric",
    "usage": "usage",
    "sync list": "sync list",
    "sync catalog": "sync catalog",
    "sync status": "sync status missing",
    "sync run": "sync run missing",
    "sync discard": (
        "sync discard missing --expect 12345678-1234-4234-9234-123456789abc"
    ),
    "curation home": "curation home",
    "curation teams list": "curation teams list",
    "curation teams view": "curation teams view missing",
    "curation teams clear": "curation teams clear missing --expect-revision 0",
    "login": "login",
    "logout": "logout",
    "access people list": "access people list",
    "access people view": "access people view missing",
    "access people explain": "access people explain first@example.com",
    "access people actions": "access people actions first@example.com",
    "access people suspend": "access people suspend missing --reason request",
    "access people unsuspend": "access people unsuspend missing",
    "access assignments list": "access assignments list",
    "access assignments view": "access assignments view missing",
    "access assignments create": (
        "access assignments create --domain example.com --provider oidc --role viewer"
    ),
    "access assignments edit": (
        "access assignments edit "
        "12345678-1234-4234-9234-123456789abc --revision 1 --role viewer"
    ),
    "access assignments revoke": (
        "access assignments revoke 12345678-1234-4234-9234-123456789abc --revision 1"
    ),
    "access invitations list": "access invitations list",
    "access invitations view": "access invitations view missing",
    "access invitations create": (
        "access invitations create --email first@example.com "
        "--provider oidc --role viewer"
    ),
    "access invitations revoke": (
        "access invitations revoke 12345678-1234-4234-9234-123456789abc --revision 1"
    ),
    "access roles": "access roles",
    "access actions": "access actions",
    "assistants show": "assistants show",
    "assistants can": "assistants can find_order --as first@example.com",
    "access test": "access test --email first@example.com",
    "access password-link": "access password-link first@example.com",
    "access pauses": "access pauses",
    "access pause": "access pause app purchasing",
    "access resume": "access resume connection shop",
    "auth login": "auth login",
    "auth status": "auth status",
    "auth token": "auth token",
    "auth logout": "auth logout",
    "search": "search revenue",
    "metric": "metric missing",
    "metric list": "metric list",
    "metric mine": "metric mine",
    "metric values": "metric values missing",
    "metric rows": "metric rows missing",
    "dataset": "dataset missing",
    "term": "term missing",
    "lineage": "lineage missing",
    "model sql": "model sql missing",
    "model preview": "model preview missing",
    "model profile": "model profile missing",
    "model tests": "model tests missing",
    "quality": "quality",
    "source list": "source list",
    "source profile": "source profile raw_sample_ecommerce.orders",
    "source preview": "source preview raw_sample_ecommerce.orders",
    "query": "query --dataset missing --aql x",
    "query-results show": "query-results show missing",
    "query-results csv": "query-results csv missing --output result.csv",
    "budgets set": "budgets set missing --grain month --from 2027-01 --values 1",
    "budgets list": "budgets list missing",
    "records orphans": "records orphans",
    "records list": "records list missing --key k",
    "records history": "records history missing 6f1c2d3e-0000-4000-8000-000000000000",
    "reports list": "reports list",
    "reports show": "reports show missing.html",
    "reports definition": "reports definition missing.html",
    "reports preview": "reports preview missing.html",
    "page preview": "page preview missing --png",
    "sa keygen": "sa keygen missing",
    "sa revoke": "sa revoke missing --kid missing",
    "sa api-key create": "sa api-key create missing --output /nonexistent/mb-key",
    "sa api-key revoke": "sa api-key revoke missing --id missing",
    "secrets status": "secrets status",
    "connections list": "connections list",
    "connections revoke": "connections revoke missing",
    "verify": "verify --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --first-deploy",
    "verify-baseline": "verify-baseline --out baseline.json",
    "ops audit": "ops audit",
    "ops top": "ops top",
    "ops usage": "ops usage",
    "ops run": "ops run 12345678-1234-1234-1234-123456789abc",
    "ops queries": "ops queries",
    "ops diff": "ops diff aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "ops doctor": "ops doctor",
    "ops check": "ops check",
    "ops explain": "ops explain model:model.project.orders",
    "ops disk": "ops disk",
    "ops bench": "ops bench --scale 0.1",
    "ops rollback": "ops rollback",
    "ops restore-test": "ops restore-test latest",
    "ops refresh": "ops refresh",
    "ops refresh-status": "ops refresh-status",
    "ops request": "ops request 12345678-1234-1234-1234-123456789abc",
}


def registered_commands() -> set[str]:
    listed = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)
    return {each["name"] for each in listed["commands"]}


REFUSALS += [
    (argv, 2, "remote.url")
    for name, argv in REMOTE_ARGV.items()
    if name in registered_commands()
]


@pytest.fixture(autouse=True)
def isolated_auth(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("MB_URL", "MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)


# A list of the templates cannot be refused.
EXEMPT = {"templates list"}


def test_the_table_has_a_row_for_every_command() -> None:
    commands = registered_commands()
    rows = {
        name
        for name in commands
        for argv, *_ in REFUSALS
        if argv == name or argv.startswith(f"{name} ")
    }

    assert rows == commands - EXEMPT


def test_an_unlisted_new_command_still_fails_coverage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def invented(json_output: bool = False) -> None:
        raise AssertionError("Coverage must inspect this command without running it")

    monkeypatch.setattr(app, "registered_commands", list(app.registered_commands))
    app.command("invented")(invented)
    with pytest.raises(AssertionError):
        test_the_table_has_a_row_for_every_command()


@pytest.mark.parametrize(("argv", "exit_code", "code"), REFUSALS)
def test_a_refusal_carries_every_field_and_the_exit_code_its_kind_has(
    argv: str,
    exit_code: int,
    code: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(tmp_path)

    result = CliRunner().invoke(app, [*argv.split(), "--json"])

    document = json.loads(result.stdout)
    refusal = document["refusals"][0]
    assert (result.exit_code, refusal["code"], document["ok"]) == (
        exit_code,
        code,
        False,
    )
    assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}
    assert refusal["rule"]


PROMPTS = {"input", "getpass", "prompt", "confirm", "edit", "pager", "echo_via_pager"}
STANDARD_INPUT = {"stdin", "__stdin__"}


def asks(tree: ast.AST) -> list[int]:
    """The lines that ask a person something: a prompt, or a read of this
    process's standard input. Setting it to None reads nothing, and neither does
    the pipe to a child process."""
    modules = {"sys"} | {
        alias.asname
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        for alias in node.names
        if alias.name == "sys" and alias.asname
    }
    lines = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            func = node.func
            name = func.attr if isinstance(func, ast.Attribute) else ""
            asked = (name or getattr(func, "id", "")) in PROMPTS
        elif isinstance(node, ast.Attribute):
            asked = (
                node.attr in STANDARD_INPUT
                and isinstance(node.ctx, ast.Load)
                and isinstance(node.value, ast.Name)
                and node.value.id in modules
            )
        elif isinstance(node, ast.ImportFrom):
            asked = node.module == "sys" and any(
                alias.name in STANDARD_INPUT for alias in node.names
            )
        else:
            asked = False
        if asked:
            lines.append(node.lineno)
    return sorted(lines)


def test_no_command_asks_a_question() -> None:
    asking = []
    for path in SOURCE.rglob("*.py"):
        if "secrets" in path.relative_to(SOURCE).parts[:2] or path.stem == "secrets":
            continue
        asking += [f"{path.name}:{line}" for line in asks(ast.parse(path.read_text()))]
    assert asking == []


@pytest.mark.parametrize(
    ("source", "lines"),
    [
        ("import sys\nsys.stdin.read()", [2]),
        ("import sys as system\nsystem.stdin.readline()", [2]),
        ("from sys import stdin\nstdin.read()", [1]),
        ("import sys\nfor line in sys.__stdin__:\n    pass", [2]),
        ("import sys\nasked = json.load(sys.stdin)", [2]),
        ("input('ok?')", [1]),
        ("typer.confirm('ok?')", [1]),
        ("import sys\nsys.stdin = None", []),
        ("process.stdin.close()", []),
    ],
)
def test_what_counts_as_asking(source: str, lines: list[int]) -> None:
    assert asks(ast.parse(source)) == lines


def test_page_preview_requires_png_with_an_actionable_field() -> None:
    reply = CliRunner().invoke(app, ["page", "preview", "overview", "--json"])
    assert reply.exit_code == 2
    document = json.loads(reply.stdout)
    refusal = document["refusals"][0]
    assert refusal["field"] == "--png"
    assert "mb page preview overview --png" in refusal["suggestion"]
