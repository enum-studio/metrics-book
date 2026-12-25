import json
import os
import shlex
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
from cli_support import Shipped
from typer.testing import CliRunner

from metrics_book.assets.public_documents import APP_STARTER, APP_STARTER_FILES
from metrics_book.cli import app
from metrics_book.init.agents import with_managed_block
from metrics_book.output import codes

ROOT = Path(__file__).resolve().parents[4]
OPS = {
    "ops usage",
    "ops audit",
    "ops top",
    "ops run",
    "ops queries",
    "ops diff",
    "ops doctor",
    "ops check",
    "ops explain",
    "ops disk",
    "ops bench",
    "ops rollback",
    "ops restore-test",
    "ops request",
    "ops refresh",
    "ops refresh-status",
}
REMOTE = {
    "login",
    "logout",
    "auth login",
    "auth status",
    "auth token",
    "auth logout",
    "search",
    "metric",
    "dataset",
    "term",
    "lineage",
    "query",
    "query-results show",
    "query-results csv",
    "reports list",
    "reports show",
    "reports definition",
    "sa keygen",
    "sa revoke",
    "sa api-key create",
    "sa api-key revoke",
    "connections list",
    "connections revoke",
    "ask limits show",
    "ask limits set",
}
REMOTE |= OPS
CHANGING = {
    "ops explain",
    "ops disk",
    "ops bench",
    "ops rollback",
    "ops restore-test",
    "ops refresh",
    "login",
    "logout",
    "auth login",
    "auth logout",
    "sa keygen",
    "sa revoke",
    "sa api-key create",
    "sa api-key revoke",
    "connections revoke",
    "ask limits set",
}


def phase_6_commands() -> dict[str, dict[str, object]]:
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0
    document = json.loads(result.stdout)
    return {command["name"]: command for command in document["commands"]}


def test_all_phase_6_leaves_publish_the_agent_contract() -> None:
    commands = phase_6_commands()
    assert commands.keys() >= REMOTE
    assert {name for name in commands if name.startswith("ops ")} == OPS
    for name, command in commands.items():
        options = {flag for option in command["options"] for flag in option["names"]}
        assert "--json" in options, name
        assert f"mb {name}" in command["example"], name
        assert command["refusal_codes"], name
        assert set(command["refusal_codes"]) <= set(codes.ALL), name
        if name in REMOTE:
            assert "--url" in options, name
            assert codes.REMOTE_URL in command["refusal_codes"], name
            help_result = CliRunner().invoke(app, [*name.split(), "--help"])
            assert help_result.exit_code == 0
            assert "--url" in help_result.stdout, name
            assert "Example:" in help_result.stdout, name
        if name in CHANGING:
            assert "--dry-run" in options, name
    assert "--dry-run" not in {
        flag for option in commands["query"]["options"] for flag in option["names"]
    }
    for name in ("dev up", "init"):
        flags = {
            flag for option in commands[name]["options"] for flag in option["names"]
        }
        # Phase 7 adds explicit monitoring activation to dev up alone.
        assert ("--with-monitoring" in flags) == (name == "dev up")


@pytest.mark.parametrize("name", sorted(REMOTE))
def test_remote_leaf_options_and_result_contract(name: str) -> None:
    # Run the example as a shell would, home expansion included.
    example = [
        os.path.expanduser(word) if word.startswith("~/") else word
        for word in shlex.split(phase_6_commands()[name]["example"])[1:]
    ]
    if name == "query":
        index = example.index("--file")
        example[index : index + 2] = [
            "--aql",
            "explore { measures { total_net_sales_excl_vat } }",
        ]
    # An invalid explicit origin refuses before storage or credential resolution.
    if "--url" in example:
        example[example.index("--url") + 1] = "http://metrics.example.com"
    else:
        example += ["--url", "http://metrics.example.com"]
    if "--json" not in example:
        example.append("--json")
    result = CliRunner().invoke(app, example)
    assert result.exit_code == 2, name
    document = json.loads(result.stdout)
    assert {"command", "ok", "changed", "checks", "refusals"} <= document.keys()
    assert document["command"] == name and document["ok"] is False
    assert document["refusals"][0]["code"] == codes.REMOTE_URL
    for refusal in document["refusals"]:
        assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}
        assert refusal["field"] and refusal["rule"] and refusal["suggestion"]
    root = CliRunner().invoke(
        app, ["--url", "https://metrics.example.com", *name.split(), "--json"]
    )
    assert root.exit_code == 2
    assert json.loads(root.stdout)["refusals"][0]["code"] == codes.ROOT_OPTION


def test_managed_guidance_publishes_remote_contract_and_preserves_user_text() -> None:
    source = ROOT / "apps/cli/src/metrics_book/assets/project/agents_managed_block.md"
    block = source.read_text()
    guidance = block + "".join(
        topic.read_text()
        for topic in sorted((source.parents[1] / "agents").glob("*.md"))
    )
    for name in REMOTE:
        assert f"mb {name}" in guidance, name
    for contract in (
        "https://amql.org/docs/reference/aml",
        "https://amql.org/docs/reference/aql",
        "MB_URL",
        "MB_API_KEY",
        "MB_CLIENT_ID",
        "MB_PRIVATE_KEY_FILE",
        "~/.config/mb/credentials.json",
        "ops:write",
        "ops-write.json",
        "0600",
        "0700",
        "precedence",
        "only token-output exception",
        "Phase 7",
        "After a deploy",
        "get_query_page",
        "first page",
        "csv_url",
        "mb query --csv",
    ):
        assert contract in guidance, contract
    original = (
        "# Our project\n\nOur own introduction.\n\n" + block + "\nOur own rules.\n"
    )
    rewritten = with_managed_block(original)
    assert rewritten.startswith("# Our project\n\nOur own introduction.\n\n")
    assert rewritten.endswith("\nOur own rules.\n")
    assert rewritten.count("<!-- metrics-book:begin -->") == 1
    assert rewritten.count("<!-- metrics-book:end -->") == 1
    assert with_managed_block(rewritten) == rewritten
    example = (ROOT / "examples/ecommerce/AGENTS.md").read_text()
    assert with_managed_block(example) == example
    reference = ROOT / "apps/docs/src/content/docs/reference/cli/commands.md"
    for name in ("query-results show", "query-results csv"):
        assert f"mb {name}" in reference.read_text(), name


def test_wheel_publishes_the_canonical_public_documents(
    tmp_path: Path, shipped: Shipped
) -> None:
    wheel = shipped.path
    with zipfile.ZipFile(wheel) as archive:
        packaged = archive.read("metrics_book/remote/openapi.json")
        changelog = archive.read("metrics_book/assets/changelog.md")
        # mb apps new copies these, from the wheel as from a checkout.
        starter = {
            name: archive.read(f"metrics_book/{APP_STARTER}/{name}")
            for name in APP_STARTER_FILES
        }
    assert json.loads(packaged) == json.loads(
        (ROOT / "apps/api/openapi.json").read_text()
    )
    assert packaged.count(b"\n") == 1
    assert starter == {
        name: (ROOT / "examples/app-starter" / name).read_bytes()
        for name in APP_STARTER_FILES
    }
    assert changelog == (ROOT / "apps/docs/src/content/docs/changelog.md").read_bytes()
    probe = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.path.insert(0, sys.argv[1]); "
            "from metrics_book.assets.public_documents import "
            "CHANGELOG, public_document; "
            "from metrics_book.remote.contracts import operation, validate_response; "
            "assert operation('query').path == '/api/v1/query'; "
            "validate_response('list_reports', 200, []); "
            "assert '## Unreleased' in public_document(CHANGELOG).read_text()",
            str(wheel),
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    assert probe.returncode == 0, probe.stderr
