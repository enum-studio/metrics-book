import json
import subprocess
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest
from cli_support import semgrep_scan_path

from metrics_book.checks.tools import TOOLS

REPOSITORY = Path(__file__).resolve().parents[4]
RULE = "no_fetch_outside_guarded_fetcher.yml"
ENGINE = "apps/api/src/semantic/engine.ts"
PATHS = (
    "apps/api/src/semantic/requests.ts",
    "apps/api/src/rest/engine.ts",
    "apps/web/src/apps/api/src/semantic/x.ts",
    "apps/web/src/apps/api/src/auth/oidc-discovery.ts",
    "apps/web/src/apps/api/src/http/guarded-fetch.ts",
    "apps/web/src/shell/other.ts",
    "apps/web/src/api/client.ts",
    "apps/web/src/apps/web/src/shell/brand.ts",
    "packages/charts/src/render.ts",
    "apps/site/packages/charts/src/a.test.ts",
)
BRAND = "apps/web/src/shell/brand.ts"
WEB_TESTS = (
    "apps/web/src/shell/theme.test.ts",
    "apps/web/src/shell/shell-api.stack.test.tsx",
)
CHARTS_TEST = "packages/charts/src/index.test.ts"


@pytest.fixture(scope="module")
def semgrep_hits(scanner: str) -> dict[str, dict[str, list[int]]]:
    # A real scan is needed: semgrep --test ignores a rule's paths block.
    state = semgrep_scan_path(REPOSITORY)
    state.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=state) as directory:
        root = Path(directory)
        for rule in (RULE, "no_anfra_client_outside_engine.yml"):
            (root / rule).write_bytes(
                (REPOSITORY / ".semgrep/rules" / rule).read_bytes()
            )
        sources = dict.fromkeys(
            (*PATHS, ENGINE, BRAND, *WEB_TESTS, CHARTS_TEST),
            'await fetch("http://anfra:7878/core.status");\n',
        )
        sources[ENGINE] = (REPOSITORY / ENGINE).read_text() + "\n" + sources[ENGINE]
        sources[ENGINE] += (
            'import { request } from "undici";\nimport { get } from "node:http";\n'
        )
        clients, _ = client_sources()
        for name, module in clients.items():
            statement = (
                REEXPORTS[name].format(module=module)
                if name in REEXPORTS
                else f'export * from "{module}";\n'
                if name.endswith("export.ts")
                else f'import createClient from "{module}";\n'
            )
            sources[name] = sources.get(name, "") + statement
        for name, module in TYPED_CLIENT_IN_API.items():
            statement = REEXPORTS.get(name, 'import {{ createApi }} from "{module}";\n')
            sources[name] = statement.format(module=module)
        for name in TYPED_CLIENT_IN_API_TESTS:
            sources[name] = 'import { createApi } from "@metrics-book/client";\n'
        sources["apps/web/src/api/schema.ts"] = (
            'export type { paths } from "@metrics-book/client";\n'
        )
        hosts, _ = host_sources()
        sources.update(
            {name: "".join(statements) for name, statements in hosts.items()}
        )
        for name, source in sources.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(source)
        result = subprocess.run(
            [
                "docker",
                "exec",
                "--workdir",
                str(root),
                scanner,
                "semgrep",
                "scan",
                "--jobs=1",
                "--metrics=off",
                "--no-git-ignore",
                "--config=" + RULE,
                "--config=no_anfra_client_outside_engine.yml",
                "--json",
                ".",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
    report = json.loads(result.stdout)
    assert report["errors"] == []
    hits: dict[str, dict[str, list[int]]] = {}
    for hit in report["results"]:
        hits.setdefault(hit["check_id"], {}).setdefault(hit["path"], []).append(
            hit["start"]["line"]
        )
    return hits


@pytest.mark.parametrize("path", PATHS)
def test_other_files_are_guarded(
    semgrep_hits: dict[str, dict[str, list[int]]], path: str
) -> None:
    fetch_hits = semgrep_hits["no-fetch-outside-guarded-fetcher"]
    assert fetch_hits.get(path) == [1]


def test_only_the_commented_fetch_is_exempt(
    semgrep_hits: dict[str, dict[str, list[int]]],
) -> None:
    first_extra_line = len((REPOSITORY / ENGINE).read_text().splitlines()) + 2
    fetch_hits = semgrep_hits["no-fetch-outside-guarded-fetcher"]
    assert fetch_hits.get(ENGINE) == list(range(first_extra_line, first_extra_line + 3))


def test_only_named_spa_files_are_exempt(
    semgrep_hits: dict[str, dict[str, list[int]]],
) -> None:
    assert BRAND not in semgrep_hits["no-fetch-outside-guarded-fetcher"]
    assert semgrep_hits["no-fetch-outside-guarded-fetcher"].keys().isdisjoint(WEB_TESTS)


def test_only_chart_tests_are_exempt_in_the_charts_package(
    semgrep_hits: dict[str, dict[str, list[int]]],
) -> None:
    assert CHARTS_TEST not in semgrep_hits["no-fetch-outside-guarded-fetcher"]


# The typed client of /api/v1: the SPA may import it, the api never.
TYPED_CLIENT = "apps/web/src/api/client.ts"
TYPED_CLIENT_IN_API = {
    "apps/api/src/rest/typed.ts": "@metrics-book/client",
    # Production code whose name only looks like a test's.
    "apps/api/src/rest/typed.testing.ts": "@metrics-book/client",
    "apps/api/src/services/typed.ts": "@metrics-book/client/dist/index.js",
    "apps/api/src/semantic/typed.ts": "../../../../packages/client/src/index.ts",
    "apps/api/src/semantic/engine-typed.ts": (
        "../../node_modules/@metrics-book/client/dist/index.js"
    ),
    "apps/api/src/rest/reexport.ts": "@metrics-book/client",
    "apps/api/src/rest/type-reexport.ts": "@metrics-book/client",
    "apps/api/src/services/type-reexport.ts": "../../../../packages/client/src",
}
# The api's tests call it through the published client, as a custom frontend
# does, to prove the contract; they ship nothing, so the rule leaves them be.
# Names that only look like tests stay refused (TYPED_CLIENT_IN_API above).
TYPED_CLIENT_IN_API_TESTS = (
    "apps/api/src/auth/declared-apps_security_test.ts",
    "apps/api/src/rest/typed.test.ts",
)
TYPE_EXPORT = 'export type {{ paths }} from "{module}";\n'
# Named re-exports, a value and a type-only one, each on line 1. semgrep reads
# `export { x } from` as an import; `export type { x } from` needs the regex.
REEXPORTS = {
    "apps/api/src/rest/reexport.ts": 'export {{ createApi }} from "{module}";\n',
    "apps/api/src/rest/type-reexport.ts": (
        'export type {{ paths }} from "{module}";\n'
    ),
    "apps/api/src/services/type-reexport.ts": (
        'export type {{\n  paths,\n  components,\n}} from "{module}";\n'
    ),
    "apps/api/src/services/reexport.ts": 'export {{ coreClient }} from "{module}";\n',
    "apps/api/src/services/type-export.ts": TYPE_EXPORT,
    "apps/web/src/reports/type-export.ts": TYPE_EXPORT,
}


def client_sources() -> tuple[dict[str, str], tuple[str, ...]]:
    guarded = (
        # The SPA's own client imports @metrics-book/client, not openapi-fetch.
        TYPED_CLIENT,
        "apps/web/src/api/other.ts",
        "apps/web/src/apps/web/src/api/client.ts",
        "apps/web/src/reports/client.ts",
        "apps/web/src/reports/api.ts",
        "apps/web/src/reports/common.ts",
        "apps/web/src/reports/export.ts",
        "apps/web/src/reports/relative.ts",
        "apps/api/src/services/reexport.ts",
        "apps/api/src/services/type-export.ts",
        "apps/web/src/reports/type-export.ts",
    )
    sources = {name: "openapi-fetch" for name in guarded}
    sources["apps/api/src/services/reexport.ts"] = "@holistics/anfra-sdk/api"
    sources["apps/web/src/reports/type-export.ts"] = "@holistics/anfra-sdk/api"
    sources["apps/web/src/reports/api.ts"] = "@holistics/anfra-sdk/api"
    sources["apps/web/src/reports/relative.ts"] = (
        "../../node_modules/@holistics/anfra-sdk/dist/api.js"
    )
    sources["apps/web/src/reports/export.ts"] = "@holistics/anfra-sdk/api"
    sources["apps/web/src/reports/common.ts"] = "@holistics/anfra-sdk/common"
    sources["apps/web/src/reports/host.ts"] = "@holistics/anfra-sdk/host"
    sources["apps/web/src/reports/plugins.ts"] = "@holistics/anfra-sdk/plugins"
    return sources, guarded


def host_sources() -> tuple[dict[str, tuple[str, ...]], int]:
    host = "apps/web/src/reports/host.ts"
    approved = ("{ DataAppError, fromHttpStatus }", "{ fromHttpStatus, DataAppError }")
    bindings = (
        *approved,
        "{ DataAppError, fromHttpStatus, callFailed }",
        "* as common",
        "common",
        "common, { DataAppError, fromHttpStatus }",
        "{ callFailed }",
    )
    imports = tuple(
        f'import {names} from "@holistics/anfra-sdk/common";\n' for names in bindings
    ) + tuple(
        f'import {names} from "{module}";\n'
        for module in (
            "@holistics/anfra-sdk/common/index.js",
            "@holistics/anfra-sdk/common/../api",
            "@holistics/anfra-sdk/common/dist/api.js",
        )
        for names in (*approved, "{ DataAppError as X, fromHttpStatus }")
    )
    sources = {
        host: (*imports, 'import createClient from "@holistics/anfra-sdk/host";\n'),
        "apps/web/src/reports/other.ts": imports[:2],
        "apps/web/src/reports/nested/host.ts": imports[:2],
        "apps/web/src/apps/web/src/reports/host.ts": imports[:2],
    }
    return sources, len(approved)


def test_no_app_file_but_the_engine_may_import_openapi_fetch(
    semgrep_hits: dict[str, dict[str, list[int]]],
) -> None:
    _, guarded = client_sources()
    hits = semgrep_hits["no-anfra-client-outside-engine"]
    assert sorted(
        name
        for name, lines in hits.items()
        for _ in lines
        if name not in host_sources()[0]
    ) == sorted(name for name in guarded if "/reports/" not in name)
    report_hits = semgrep_hits["report-host-sdk-only"]
    assert set(guarded) <= hits.keys() | report_hits.keys()


def test_the_api_never_imports_the_typed_client(
    semgrep_hits: dict[str, dict[str, list[int]]],
) -> None:
    hits = semgrep_hits["no-typed-client-in-api"]
    assert hits == {name: [1] for name in TYPED_CLIENT_IN_API}
    assert "apps/web/src/api/schema.ts" not in hits


def test_only_the_report_host_may_import_the_two_error_helpers(
    semgrep_hits: dict[str, dict[str, list[int]]],
) -> None:
    sources, approved = host_sources()
    host = "apps/web/src/reports/host.ts"
    hits = [
        (name, line)
        for rule, paths in semgrep_hits.items()
        if rule.startswith("report-host-sdk-")
        for name, lines in paths.items()
        for line in lines
    ]
    expected = [
        (name, line)
        for name, statements in sources.items()
        for line in range(
            approved + 1 if name == host else 1,
            len(statements) if name == host else len(statements) + 1,
        )
    ]
    _, guarded = client_sources()
    expected += [(name, 1) for name in guarded if "/reports/" in name]
    assert sorted(hits) == sorted(expected)
    assert all(
        len(sources[host]) not in paths.get(host, []) for paths in semgrep_hits.values()
    )
    assert "apps/web/src/reports/plugins.ts" not in {name for name, _ in hits}


@pytest.fixture(scope="module")
def scanner(tool_container: Callable[[str], str]) -> str:
    return tool_container(TOOLS["semgrep"].image)
