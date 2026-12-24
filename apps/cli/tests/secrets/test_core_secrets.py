"""The core's own secrets, from core.yml, next to a project's in every command."""

import ast
import hashlib
import json
import re
from pathlib import Path

import pytest
import yaml
from secrets_support import VALUE, Mb, Terminal, names_held, stack_yml

from metrics_book.dev.stack import ROLE_PASSWORD_NAMES
from metrics_book.project import parse_stack
from metrics_book.secrets import CONTAINERS, load_manifest
from metrics_book.secrets.manifest import WAREHOUSE_DBT_SECRETS
from metrics_book_runner.warehouses import WarehouseError, load_warehouse

OPTIONAL_NAMES = {
    "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
    "BENCHMARK_WAREHOUSE_DATABASE_URL",
}


def test_private_key_names_never_show_a_scalar_hint(tmp_path: Path) -> None:
    (tmp_path / "secrets.yml").write_text("")
    keys = [
        secret
        for secret in load_manifest(tmp_path).secrets
        if secret.name.endswith("_PRIVATE_JWK")
    ]
    assert keys
    assert all(not secret.show_hint for secret in keys)


def test_preview_signing_key_is_optional_and_jobs_only(
    tmp_path: Path, project: Path, mb: Mb
) -> None:
    (tmp_path / "secrets.yml").write_text("")
    secret = load_manifest(tmp_path).get("REPORT_PREVIEW_PRIVATE_JWK")
    assert secret is not None
    assert secret.used_by == ("jobs",)
    assert not secret.required
    assert not secret.held_by
    assert "REPORT_PREVIEW_PRIVATE_JWK" in listed(mb)["jobs"]
    assert ("jobs", "REPORT_PREVIEW_PRIVATE_JWK") not in missing(mb)


POSTGRES_NAMES = {
    "jobs": {
        "WAREHOUSE_DATABASE_URL",
        "WAREHOUSE_READER_DATABASE_URL",
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
    },
    "serve_init": {"WAREHOUSE_READER_DATABASE_URL"},
    "anfra": {"PGPASSWORD"},
}

# What the core's containers read that holds no secret, and why.
NOT_SECRETS = {
    "MB_LANE": "the non-secret marker limiting lane entry to one exec",
    "MB_DEV_STACK": "the dev overlay's mark, with which a stack may start no sender",
    "DESTINATION__REPLACE_STRATEGY": "how dlt replaces a feed's table in one step",
    "OPENSSL_CONF": "no settings of OpenSSL's own for an action's sender",
    "OPENSSL_MODULES": "no code for OpenSSL to load in an action's sender",
    "OPENSSL_ENGINES": "no code for OpenSSL to load in an action's sender",
    "SSL_CERT_FILE": "the image's public certificates, for an action's sender",
    "SSL_CERT_DIR": "the image's public certificates, for an action's sender",
    "RUNNER_MARTS_FD": "the marts root descriptor handed to the store-permission child",
    "RUNNER_MARTS_TRUSTED": "whether root found the marts root already runner-owned",
    "MB_SYNC_ENABLED": "whether the image contains checked sync declarations",
    "SYNC_DEFINITION_DIGEST": "digest of the image's reviewed definition bytes",
    "SYNC_ACTIVATION_SHA": "operator-vouched first-parent history anchor",
    "SYNC_REPOSITORY": "the operator-selected GitHub repository name",
    "SYNC_BRANCH": "the protected deployment branch",
    "SYNC_STATE_URI": "private jobs-only uid-1003 dlt state",
    "SYNC_API_ORIGIN": "operator-selected API origin for local observation",
    "MB_SYNC_API_ORIGIN": "operator-selected API origin for local observation",
    "MB_SYNC_JOBS_CONTAINER": "operator-selected jobs container for local observation",
    "RUNNER_SHARED_STORE_URIS": "public volume URIs whose owner repairs access",
    "REPORT_PREVIEW_API_URL": "the api origin reached through the preview network",
    "REPORT_PREVIEW_ASSETS_URI": "the immutable pinned browser asset cache",
    "KIT_PREVIEW_URI": "where the dev overlay's kit render writes its PNGs",
    "KIT_PREVIEW_SCRIPT_SECONDS": "how long a navigation script may hold a preview",
    "ALLOW_ANONYMOUS_ACCESS": "a second lock for the public sample demo",
    "ALERT_RECEIVER": "the selected native receiver, never its credential",
    "ALERT_EMAIL_TO": "the public receiver's destination address",
    "ALERT_EMAIL_FROM": "the public receiver's sender address",
    "ALERT_EMAIL_SMARTHOST": "the public SMTP host and port",
    "ALERT_EMAIL_USERNAME": "the public SMTP login name",
    "TRAEFIK_METRICS_URL": "a validated literal scrape URL without credentials",
    "GATUS_CONFIG_PATH": "the mounted native configuration file",
    "BACKUP_PATH": "the host's encrypted backup directory bind source",
    "NODE_TEXTFILE_DIRECTORY": "the host timer's public textfile destination",
    "CREDENTIALS_DIRECTORY": "systemd directory for public kernel crash-dump settings",
    "POSTGRES_INITDB_ARGS": "group-readable sandbox storage for the disk monitor",
    "RESTORE_SANDBOX_URI": "read-only sandbox volume for filesystem measurements",
    "RESTORE_DISK_FLOOR_BYTES": "minimum shared filesystem free bytes",
    "RESTORE_DATA_CEILING_BYTES": "maximum allocated sandbox bytes",
    "RESTORE_TIMEOUT_SECONDS": "bounded total restore wall time",
    "BACKUP_URI": "the same-uid writable local encrypted backup directory",
    "BACKUP_AGE_RECIPIENT": "the public age recipient used to encrypt backups",
    "MB_SECRETS_PROVIDER": "names the provider the entrypoint reads secrets from",
    "NODE_ENV": "Node's mode, production in the api image",
    "ALLOW_DEV_SIGN_IN": "a switch that opens the dev sign-in",
    "PUBLIC_BASE_URL": "the api's public address",
    "DATABASE_ALLOWED_HOSTS": "the operator's allowed api database hosts",
    "TRUSTED_PROXIES": "the reverse proxy's addresses",
    "APP_ORIGINS": "this deployment's origin for each app of the project",
    "CONNECTION_ORIGINS": "this deployment's origin for each connection it names",
    "PORT": "the port the api listens on",
    "SPA_DIR": "the folder the api serves the SPA from, set in the image",
    "MB_ALERT_PREVIEW_QUERY_MULTIPLE": "how many query limits alert previews may read",
    "MB_APP_TOKENS_PER_MINUTE": "how many tokens a person's apps may ask for",
    "MB_APP_GUEST_TOKENS_PER_MINUTE": "how many tokens a demo's guests may ask for",
    "MB_RECORD_READS_PER_MINUTE": "how many record reads a person's browser may make",
    "MB_APP_READS_PER_MINUTE": "how many reads one app may make for one person",
    "MB_APP_READ_KEYS": "how many keys one read of an app may name",
    "MB_APP_READ_ROWS": "how many rows one read of an app answers",
    "MB_ASSISTANT_TOOLS": "how many of the project's tools an assistant lists",
    "MB_ASSISTANT_REQUESTS": "how many requests may wait for one person",
    "MB_ASSISTANT_WRITES": "whether a development stack asks before a change",
    "MB_APP_SERVER_READS_PER_MINUTE": "how many reads one app's server may send",
    "MB_APP_WORK_PER_MINUTE": "how many pieces of work one app may set or end",
    "MB_APP_OPEN_WORK": "how many pieces of work one app may have open",
    "MB_APP_MESSAGES_PER_DAY": "how many messages a day one person gets from one app",
    "MB_APP_MESSAGES_PER_DAY_TOTAL": "how many messages a day one app sends in all",
    "ANONYMOUS_DISK_PATH": "the filesystem sampled by anonymous admission",
    "DOCS_DIR": "the folder the api serves bundled documentation from",
    "ANFRA_URL": "anfra's address on the internal query network",
    "ANFRA_HIDE_ERROR_CAUSES": "whether anfra hides query error causes",
    "ANFRA_QUERY_CACHE_ENABLED": "the core-owned result cache switch",
    "ANFRA_AML_ENGINE": "anfra's engine, for the api's compiled SQL stamp",
    "ANFRA_NODE_ENV_ANFRA_AML_ENGINE": "which engine compiles AML, rust or ts",
    "ANFRA_QUERIES_IN_FLIGHT": "the anfra queries the api runs at once, from mb sizing",
    "ANFRA_PROCESSES": "the anfra processes at ANFRA_URL's host, from mb sizing",
    "ANFRA_MEMORY": "each anfra process's memory limit, from mb sizing",
    "ANFRA_SCRATCH_MAX_BYTES": "the most disk anfra's large queries may take",
    "CERBOS_URL": "cerbos's address on the internal app network",
    "LOG_LEVEL": "how much to log",
    "GIT_SHA": "the commit the image was built from",
    "MB_RUNNER_REQUEST_SOCKET": "the worker's socket for local schedule requests",
    "MARTS_URI": "a path on the marts volume",
    "ANFRA_CONFIG_URI": "the worker-owned data-source manifest directory",
    "MB_BENCHMARK_WAREHOUSE_CONFIG": "warehouse-controlled scratch settings",
    "BUILD_ARTIFACTS_URI": (
        "a path on the build volume where a failed build's artifacts are kept"
    ),
    "LOAD_SCRATCH_URI": "a path on the build volume where dlt keeps its working files",
    "BUILD_DISK_FLOOR_BYTES": "minimum free bytes a build step keeps on its disks",
    "DUCKDB_HEADROOM_BYTES": "jobs memory a duckdb build leaves outside DuckDB",
    "LAKE_URI": "the folder the lake's catalog and marts live in",
    "LAKE_CATALOG_MAX_BYTES": "the most bytes of the lake's catalog publish reads",
    "LOAD_SCRATCH_CEILING_BYTES": "maximum bytes one pipeline's working files take",
    "MAP_TILES_MAX_BYTES": "the most bytes the stored street map tiles take",
    "SOURCES__SAMPLE_ECOMMERCE__SCALE": "how much sample data to make",
    "VICTORIAMETRICS_URL": "where metrics go using VICTORIAMETRICS_PASSWORD",
    "GATUS_URL": "where run reports go; GATUS_TOKEN is their credential",
    "PROJECT_ROOT": "the folder the api reads the project's access files from",
    "MICROSOFT_TENANT_ID": "the one Entra tenant Microsoft sign-in admits",
    "OIDC_ISSUER": "the address of the organisation's OpenID provider",
    "OIDC_PROVIDER_ID": "the name access rules give that provider",
    "MB_SEARCH_PROVIDER": "the embedding provider mb build bakes in from stack.yml",
    "MB_SEARCH_MODEL": "the embedding model mb build bakes in from stack.yml",
    "MB_EXTERNAL_CHECK_URL": "the public external status page recorded by the doctor",
    "DLT_DATA_DIR": "the pipeline's private transient state directory",
    "DLT_LOCAL_DIR": "the pipeline's local source package directory",
    "DLT_PROJECT_DIR": "the pipeline's project configuration directory",
    "RUNTIME__DLTHUB_TELEMETRY": "the pipeline's telemetry opt-in setting",
    "LOAD__DELETE_COMPLETED_JOBS": "whether dlt deletes a loaded package's files",
    "LOAD__TRUNCATE_STAGING_DATASET": "whether dlt empties a merge's staging copy",
    "NORMALIZE__WORKERS": "the processes dlt normalizes in",
    "EXTRACT__WORKERS": "the threads dlt extracts in",
    "DATA_WRITER__BUFFER_MAX_ITEMS": "the rows dlt holds before it writes a file",
    "DATA_WRITER__FILE_MAX_BYTES": "the size at which dlt starts another file",
    "MB_WAREHOUSE_PIPELINE_ENGINE": "which warehouse a monitored child queries",
    "MB_WAREHOUSE_PIPELINE_ID": "the random id that labels a child's queries",
    "MB_WAREHOUSE_PIPELINE_BYTE_CAP": "the most bytes a child's query may bill",
    "MB_WAREHOUSE_PIPELINE_PROJECT": "the cloud project a child's queries run in",
    "MB_WAREHOUSE_PIPELINE_LOCATION": "the region a child's queries run in",
    "MB_WAREHOUSE_PIPELINE_RECEIPT_FD": "the socket a child reports its queries on",
    "MB_RUN_ID": "the run a dbt step belongs to",
    "MB_RUN_PROFILES_DIR": "the folder of a run's own dbt profile",
    "DBT_ENGINE_WARN_ERROR": "whether dbt's warnings fail a build of no node",
    "DBT_SEND_ANONYMOUS_USAGE_STATS": "dbt's telemetry opt-out",
    "SNOWFLAKE_DISABLE_PLATFORM_DETECTION": "stops the driver probing cloud metadata",
    "MB_DUCKDB_EXTENSION_DIR": "the jobs image's folder of pinned DuckDB extensions",
    "DUCKDB_JE_MALLOC_CONF": "the jobs image's allocator policy for DuckDB",
    "PLAYWRIGHT_BROWSERS_PATH": "the jobs image's folder of the pinned browser",
    "PGCONNECT_TIMEOUT": "the seconds a restore's libpq child waits to connect",
    "SOURCES__SAMPLE_ECOMMERCE__END_DATE": "the last day of the sample data",
    "SOURCES__SAMPLE_ECOMMERCE__SEED": "the seed the sample data is made from",
    "LC_ALL": "the container's locale",
    "LC_CTYPE": "the container's character set",
    "XDG_DATA_HOME": "removed, so dlt keeps its state in the child's own folder",
    "MB_DEMO_PAGE_READS": "the pages the public demo reads at once",
    "MB_DEMO_REQUESTS_PER_MINUTE": "one address's request cap on the public demo",
    "MB_DEMO_QUERIES_PER_MINUTE": "one address's query cap on the public demo",
    "MB_DEMO_MIN_FREE_DISK_PERCENT": "the public demo's free disk floor",
    "HOME": "the container user's home directory",
    "TMPDIR": "the container's temporary directory",
}
# What signs a container in to the provider: the host mounts a file with both
# into api and jobs (held_by: host), so no environment holds them.
IDENTITY = {
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID",
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
}
# The restore test's own server makes its logins from these, not postgres.
SANDBOX_PASSWORDS = {"RESTORE_OWNER_PASSWORD", "RESTORE_ADMIN_PASSWORD"}
API_READS = re.compile(
    r"\b(?:environment|process\.env)(?:\??\.|,\s*\")([A-Z][A-Z0-9_]*)"
)
RUNNER_READS = re.compile(
    r"(?:environ(?:\.get)?[\[(]|required\(|environment\(|_VARIABLE = )"
    r"\"([A-Z][A-Z0-9_]*)\""
)
# A setting reaches its reader through a constant, a helper's argument or the
# dictionary a child starts with, not only as os.environ["NAME"]. So any string
# shaped like a setting's name counts as one, unless it is listed here. A name
# read in place is a setting whatever this list holds.
SETTING = r"[A-Z][A-Z0-9]*(?:_+[A-Z0-9]+)+"
NOT_SETTINGS = {
    "stack/runner/src": {
        *("OWNER_VARIABLE", "READER_VARIABLE", "URL_VARIABLE"),
        *("READER_URL_VARIABLE", "PUBLISHER_URL_VARIABLE"),
        *("BENCHMARK_URL_VARIABLE", "DIAGNOSTICS_URL_VARIABLE"),
        # The end of SOURCES__SAMPLE_ECOMMERCE__END_DATE.
        "END_DATE",
        *("ABORT_DETACHED_QUERY", "QUERY_TAG", "SNOWFLAKE_JWT", "INFORMATION_SCHEMA"),
        *("STATEMENT_TIMEOUT_IN_SECONDS", "STATEMENT_QUEUED_TIMEOUT_IN_SECONDS"),
        *("TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS"),
        *("O_PATH", "STREET_ZOOMS"),
        # The pin step.out_of_memory tells the operator to set; jobs never reads it.
        "MB_JOBS_MEMORY",
    },
    "apps/api/src": {"EAI_AGAIN"},
}


def listed(mb: Mb) -> dict[str, set[str]]:
    result = mb("list", "--json")
    assert result.exit_code == 0, result.output
    containers = json.loads(result.stdout)["containers"]
    return {
        container: {entry["name"] for entry in entries}
        for container, entries in containers.items()
    }


def missing(mb: Mb) -> set[tuple[str, str]]:
    gaps = json.loads(mb("check", "--json").stdout)["missing"]
    return {(gap["container"], gap["name"]) for gap in gaps}


def test_a_postgres_project_needs_the_three_postgres_names(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("sops", warehouse="postgres"))

    names = listed(mb)
    gaps = missing(mb)

    for container, expected in POSTGRES_NAMES.items():
        assert expected <= names[container], container
        assert {(container, name) for name in expected - OPTIONAL_NAMES} <= gaps
        assert not {(container, name) for name in OPTIONAL_NAMES} & gaps


def test_a_duckdb_project_needs_no_warehouse_url(keys_dir: Path, mb: Mb) -> None:
    names = listed(mb)
    gaps = missing(mb)

    for container, postgres_only in POSTGRES_NAMES.items():
        assert not postgres_only & names[container], container
        assert not {(container, name) for name in postgres_only} & gaps
    assert {"DATABASE_URL", "MIGRATOR_DATABASE_URL"} <= names["api"]
    assert ("jobs", "DATABASE_URL") in gaps


def test_export_reader_url_is_listed_only_for_postgres(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    for warehouse, present in (("duckdb", False), ("postgres", True)):
        (project / "stack.yml").write_text(stack_yml("sops", warehouse=warehouse))
        assert ("WAREHOUSE_EXPORT_READER_DATABASE_URL" in listed(mb)["jobs"]) is present


@pytest.mark.parametrize(
    ("provider", "key", "other"),
    [
        ("openai", "OPENAI_API_KEY", "GEMINI_API_KEY"),
        ("gemini", "GEMINI_API_KEY", "OPENAI_API_KEY"),
    ],
)
def test_a_search_key_applies_only_to_the_provider_stack_yml_names(
    project: Path, keys_dir: Path, mb: Mb, provider: str, key: str, other: str
) -> None:
    text = stack_yml("sops").replace("provider: openai", f"provider: {provider}")
    (project / "stack.yml").write_text(text)

    names = listed(mb)

    for container in ("jobs", "api"):
        assert key in names[container]
        assert other not in names[container]
    assert ("jobs", key) not in missing(mb)


def test_set_accepts_a_core_name(
    project: Path, keys_dir: Path, mb: Mb, terminal: Terminal
) -> None:
    result = mb("set", "DATABASE_URL", "--container", "jobs")

    assert result.exit_code == 0, result.output
    assert names_held(project, "jobs") == {"DATABASE_URL"}
    assert ("jobs", "DATABASE_URL") not in missing(mb)


def test_set_refuses_a_per_container_name_without_its_container(
    keys_dir: Path, mb: Mb, terminal: Terminal
) -> None:
    result = mb("set", "DATABASE_URL")

    assert result.exit_code == 2
    assert "own value in each of api, jobs" in result.output
    assert terminal.prompts == []


def test_check_refuses_one_value_in_two_containers_for_a_per_container_name(
    keys_dir: Path, mb: Mb, terminal: Terminal
) -> None:
    for container in ("api", "jobs"):
        assert mb("set", "DATABASE_URL", "--container", container).exit_code == 0

    shared = mb("check", "--json")
    text = mb("check").output

    assert shared.exit_code == 1
    assert json.loads(shared.stdout)["shared"] == [
        {"name": "DATABASE_URL", "containers": ["api", "jobs"]}
    ]
    assert "same value  DATABASE_URL  api, jobs" in text
    for shown in (VALUE, hashlib.sha256(VALUE.encode()).hexdigest()):
        assert shown not in shared.output + text

    terminal.value = "another_value_for_jobs_alone"
    assert mb("set", "DATABASE_URL", "--container", "jobs").exit_code == 0
    assert json.loads(mb("check", "--json").stdout)["shared"] == []


def read_by(
    repo_root: Path, compose_files: tuple[Path, ...] | None = None
) -> dict[str, set[str]]:
    """Per container, what compose, the dev overlay and the api's code name."""
    read: dict[str, set[str]] = {container: set() for container in CONTAINERS}
    for compose in compose_files or (
        repo_root / "stack/compose.yml",
        repo_root / "stack/dev/compose.dev.yml",
    ):
        services = yaml.safe_load(compose.read_text())["services"]
        for container in services:
            read.setdefault(container, set())
            for name, value in services[container].get("environment", {}).items():
                if name.isupper():
                    read[container].add(name)
                else:
                    # Native envflag aliases read the named host input directly.
                    read[container].update(re.findall(r"\$\{([A-Z][A-Z0-9_]*)", value))
    # The renderer reads the reader named by each warehouse's generated marker.
    read["anfra"] |= names_in(
        repo_root / "stack/runner/src/metrics_book_runner/warehouses",
        "*.py",
        re.compile(
            r'READER_VARIABLE = "(WAREHOUSE_[A-Z0-9]+_READER_'
            r'(?:CREDENTIALS_JSON|PRIVATE_KEY))"'
        ),
    )
    read["api"] |= names_in(repo_root / "apps/api/src", "*.ts", API_READS)
    return read


def runner_settings(source: str) -> set[str]:
    """Every string and keyword argument shaped like a setting's name."""
    found = set(RUNNER_READS.findall(source))
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            name: str | None = node.value
        elif isinstance(node, ast.keyword):
            name = node.arg
        else:
            continue
        if name and re.fullmatch(SETTING, name):
            found.add(name)
    return found


def api_settings(source: str) -> set[str]:
    """Every name read off the environment, every quoted one in a module that
    takes the environment, and every one held in a constant anywhere, which a
    module that takes the environment may import. Elsewhere a quoted name is an
    error code or a parser's own constant.
    """
    quoted = rf"[\"'`]({SETTING})[\"'`]"
    found = set(API_READS.findall(source))
    found.update(re.findall(rf"\b(?:const|let)\s[^=;]+=\s*{quoted}", source))
    if re.search(r"\benvironment\b|\bprocess\.env\b", source):
        found.update(re.findall(quoted, source))
    for names in re.findall(r"\{([^{}]*)\}\s*=\s*(?:environment|process\.env)", source):
        found.update(re.findall(rf"\b{SETTING}\b", names))
    return found


SERVICES = {
    "stack/runner/src": ("*.py", RUNNER_READS, runner_settings),
    "apps/api/src": ("*.ts", API_READS, api_settings),
}


def settings_in(source: str, folder: str) -> set[str]:
    """What one file reads in place, and what else it names that is a setting."""
    _, reads, names = SERVICES[folder]
    return set(reads.findall(source)) | (names(source) - NOT_SETTINGS[folder])


def settings_of(repo_root: Path, folder: str) -> set[str]:
    """The settings a service's own code names, however it reads them."""
    pattern, _, names = SERVICES[folder]
    sources = [
        source.read_text()
        for source in (repo_root / folder).rglob(pattern)
        if ".test." not in source.name and "_security_test." not in source.name
    ]
    named = set[str]().union(*map(names, sources))
    assert NOT_SETTINGS[folder] <= named, "Take out what the code no longer names."
    return {name for source in sources for name in settings_in(source, folder)}


def undeclared(reads: set[str], settings: set[str], core: set[str]) -> set[str]:
    """What the runner reads in place or names, and no list holds. The identity and
    what a warehouse calls a core credential for dbt may be named, never read."""
    passed_on = (IDENTITY | set(WAREHOUSE_DBT_SECRETS)) - reads
    return (reads | settings) - set(NOT_SECRETS) - core - passed_on


def names_in(folder: Path, pattern: str, reads: re.Pattern[str]) -> set[str]:
    return {
        name
        for source in folder.rglob(pattern)
        if ".test." not in source.name and "_security_test." not in source.name
        for name in reads.findall(source.read_text())
    }


@pytest.mark.parametrize(
    "source",
    [
        'os.environ["MB_NEW"]',
        'NEW = "MB_NEW"\nos.environ[NEW]',
        'NEW: Final = "MB_NEW"\nos.environ.pop(NEW)',
        'def environment(self):\n    return {"MB_NEW": "1"}',
        'os.environ.update({"MB_NEW": "1"})',
        'environment.update(MB_NEW="1")',
        'for name in ("MB_NEW",):\n    os.getenv(name)',
    ],
)
def test_the_guards_see_a_setting_however_the_runner_reads_it(source: str) -> None:
    assert runner_settings(source) == {"MB_NEW"}


@pytest.mark.parametrize(
    "source",
    [
        "environment.MB_NEW",
        "environment?.MB_NEW",
        'environment["MB_NEW"]',
        "process.env['MB_NEW']",
        'const value = environment[name];\nlimit(\n  "MB_NEW",\n  4,\n)',
        'readDatabaseUrl(process.env, "MB_NEW")',
        'export const NEW = "MB_NEW";',
        'const NEW: string = "MB_NEW" as const;',
        "const { MB_NEW } = process.env;",
        "const { MB_NEW: renamed = '4' } = environment;",
    ],
)
def test_the_guards_see_a_setting_however_the_api_reads_it(source: str) -> None:
    assert api_settings(source) == {"MB_NEW"}


@pytest.mark.parametrize(
    "name",
    [
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
        "DBT_ENV_SECRET_WAREHOUSE_PASSWORD",
        "QUERY_TAG",
    ],
)
def test_a_name_the_runner_may_mention_is_refused_when_it_reads_it(
    name: str, tmp_path: Path
) -> None:
    (tmp_path / "secrets.yml").write_text("")
    core = {s.name for s in load_manifest(tmp_path).secrets if not s.held_by}
    folder = "stack/runner/src"
    for source, refused in (
        (f'os.environ["{name}"]', {name}),
        (f'NAME = "{name}"', set()),
    ):
        reads = set(RUNNER_READS.findall(source))
        assert undeclared(reads, settings_in(source, folder), core) == refused


def test_every_variable_a_core_container_reads_is_declared_or_not_a_secret(
    repo_root: Path, tmp_path: Path
) -> None:
    (tmp_path / "secrets.yml").write_text("")
    manifest = load_manifest(tmp_path)
    held = {s.name: s.used_by for s in manifest.secrets if s.held_by}
    assert held == {
        **dict.fromkeys(IDENTITY, ("api", "jobs")),
        **dict.fromkeys(set(ROLE_PASSWORD_NAMES) - SANDBOX_PASSWORDS, ("postgres",)),
        **dict.fromkeys(
            {
                "SYNC_GRANT_CONSUMER_PASSWORD",
                "SYNC_RESULT_WRITER_PASSWORD",
                "WAREHOUSE_EXPORT_READER_PASSWORD",
            },
            ("postgres",),
        ),
        **dict.fromkeys(SANDBOX_PASSWORDS, ("restore_sandbox",)),
    }
    read = read_by(repo_root)
    core = {
        c: {s.name for s in manifest.for_container(c) if not s.held_by} for c in read
    }
    named = read | {"api": read["api"] | settings_of(repo_root, "apps/api/src")}
    # jobs, serve_init and restore run the same runner code, so its reads go to either.
    runner = names_in(repo_root / "stack/runner/src", "*.py", RUNNER_READS)
    settings = settings_of(repo_root, "stack/runner/src")
    production = yaml.safe_load((repo_root / "stack/compose.yml").read_text())

    for container in read:
        declared = {s.name for s in manifest.secrets if container in s.used_by}
        if container == "postgres":
            assert read[container] == set(ROLE_PASSWORD_NAMES) - SANDBOX_PASSWORDS
        if container == "restore_sandbox":
            # The upstream image reads its superuser password as POSTGRES_PASSWORD;
            # compose passes RESTORE_ADMIN_PASSWORD under that name.
            assert (
                production["services"][container]["environment"]["POSTGRES_PASSWORD"]
                == "${RESTORE_ADMIN_PASSWORD:-}"
            )
            declared |= {"POSTGRES_PASSWORD"}
        unknown = named[container] - set(NOT_SECRETS) - declared
        assert not unknown, (container, sorted(unknown))
        by_runner = runner if container in ("jobs", "serve_init", "restore") else set()
        # A credential has a reader only where code reads it, not where it is named.
        assert core[container] <= read[container] | by_runner, container
        environment = production["services"][container].get("environment", {})
        inline = {
            "api": {"VICTORIAMETRICS_PASSWORD", "GITHUB_REVIEW_TOKEN"},
            "jobs": {"GATUS_TOKEN", "VICTORIAMETRICS_PASSWORD"},
            "restore": {
                "BACKUP_AGE_IDENTITY",
                "RESTORE_DATABASE_URL",
                "RESTORE_ADMIN_DATABASE_URL",
                "RESTORE_REQUEST_DATABASE_URL",
            },
            "victoriametrics": {"MONITORING_API_KEY"},
            "gatus": {"GATUS_TOKEN"},
            "postgres_exporter": {"DATA_SOURCE_NAME"},
            "alertmanager": {
                "ALERT_SMTP_PASSWORD",
                "ALERT_SLACK_WEBHOOK_URL",
                "ALERT_WEBHOOK_URL",
            },
        }
        assert core[container] & set(environment) == inline.get(container, set()), (
            container
        )
        if container == "restore":
            assert all(
                environment[name] == "${" + name + ":-}" for name in inline["restore"]
            )
        assert not IDENTITY & set(environment), container
    runner_core = core["jobs"] | core["serve_init"] | core["restore"]
    assert not undeclared(runner, settings, runner_core)
    # Each host-only reader is named explicitly; unrelated capitalised text
    # cannot make an unused public setting appear to have a consumer.
    # The source script delegates to the renderer installed with the CLI.
    config = ast.parse(
        (repo_root / "apps/cli/src/metrics_book/monitoring_config.py").read_text()
    )
    public_names = next(
        ast.literal_eval(node.value)
        for node in config.body
        if isinstance(node, ast.Assign)
        and any(
            isinstance(t, ast.Name) and t.id == "PUBLIC_NAMES" for t in node.targets
        )
    )
    assert set(public_names) == {
        "ALERT_RECEIVER",
        "ALERT_EMAIL_TO",
        "ALERT_EMAIL_FROM",
        "ALERT_EMAIL_SMARTHOST",
        "ALERT_EMAIL_USERNAME",
        "TRAEFIK_METRICS_URL",
    }
    host_reads = names_in(
        repo_root / "stack/monitoring", "host_metrics.py", RUNNER_READS
    )
    assert host_reads == {"NODE_TEXTFILE_DIRECTORY", "CREDENTIALS_DIRECTORY"}
    local_cli_reads = names_in(
        repo_root / "apps/cli/src/metrics_book/ops", "sync.py", RUNNER_READS
    )
    assert local_cli_reads == {"MB_SYNC_API_ORIGIN", "MB_SYNC_JOBS_CONTAINER"}
    compose_inputs = set(
        re.findall(
            r"\$\{([A-Z][A-Z0-9_]*)", (repo_root / "stack/compose.yml").read_text()
        )
    )
    assert set(NOT_SECRETS) <= settings.union(
        *named.values(), public_names, host_reads, local_cli_reads, compose_inputs
    )


@pytest.mark.parametrize(
    "path",
    [
        "stack/compose.yml",
        "apps/cli/src/metrics_book/assets/compose.yml",
        "examples/ecommerce/compose.yml",
        "stack/dev/compose.dev.yml",
        "apps/cli/src/metrics_book/dev/shipped/dev/compose.dev.yml",
    ],
)
def test_restore_secrets_are_injected_only_into_restore(
    repo_root: Path, path: str
) -> None:
    services = yaml.safe_load((repo_root / path).read_text())["services"]
    names = {
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
    }
    for container, service in services.items():
        environment = service.get("environment", {})
        assert names & set(environment) == (names if container == "restore" else set())
        if container == "restore" and "/dev/" not in path:
            assert {name: environment[name] for name in names} == {
                name: "${" + name + ":-}" for name in names
            }


@pytest.mark.parametrize(
    "name", ["WAREHOUSE_DIAGNOSTICS_DATABASE_URL", "BENCHMARK_WAREHOUSE_DATABASE_URL"]
)
def test_diagnostic_and_benchmark_credentials_are_jobs_only(
    tmp_path: Path, name: str
) -> None:
    (tmp_path / "secrets.yml").write_text("")
    manifest = load_manifest(tmp_path)
    credential = manifest.get(name)
    assert credential is not None
    assert credential.used_by == ("jobs",)
    assert credential.held_by == ""
    assert not credential.required
    for container in ("api", "serve_init", "anfra"):
        assert credential not in manifest.for_container(container)


def test_ops_optional_names_match_runtime_consumers(
    project: Path, repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest = load_manifest(project)
    for name in (
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
        "BACKUP_DATABASE_URL",
    ):
        secret = manifest.get(name)
        assert secret is not None
        assert secret.used_by == ("jobs",)
        assert not secret.required
    receivers = {
        "email": ("ALERT_SMTP_PASSWORD", "auth_password_file"),
        "slack": ("ALERT_SLACK_WEBHOOK_URL", "api_url_file"),
        "webhook": ("ALERT_WEBHOOK_URL", "url_file"),
    }
    forms = yaml.safe_load(
        (repo_root / "stack/monitoring/alertmanager.yml").read_text()
    )
    entrypoint = (repo_root / "stack/monitoring/alertmanager-entrypoint.sh").read_text()
    assert set(forms) == set(receivers)
    for receiver, (name, setting) in receivers.items():
        secret = manifest.get(name)
        assert secret is not None
        assert secret.used_by == ("alertmanager",)
        assert not secret.required
        assert forms[receiver][0][setting] == f"/run/private/{receiver}"
        assert f'require_secret "${{{name}:-}}" {name}' in entrypoint
        assert name not in NOT_SECRETS
    for forbidden in (
        "ALERT_TELEGRAM_TOKEN",
        "ALERT_WEBHOOK_BEARER",
    ):
        assert manifest.get(forbidden) is None
    for name in (
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
    ):
        secret = manifest.get(name)
        assert secret is not None
        assert secret.used_by == ("restore",)
        assert not secret.required
    overlay = yaml.safe_load((repo_root / "stack/dev/compose.dev.yml").read_text())[
        "services"
    ]
    for name, role, database, password in (
        (
            "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
            "warehouse_diagnostics",
            "warehouse",
            "WAREHOUSE_DIAGNOSTICS_PASSWORD",
        ),
        (
            "BENCHMARK_WAREHOUSE_DATABASE_URL",
            "benchmark_owner",
            "warehouse_benchmark",
            "BENCHMARK_OWNER_PASSWORD",
        ),
        (
            "BACKUP_DATABASE_URL",
            "backup_reader",
            "metrics_book",
            "BACKUP_READER_PASSWORD",
        ),
    ):
        assert password in ROLE_PASSWORD_NAMES
        assert overlay["jobs"]["environment"][name] == (
            f"postgres://{role}:${{{password}:?mb dev up writes the passwords}}"
            f"@postgres:5432/{database}"
        )
    assert {"RESTORE_OWNER_PASSWORD", "POSTGRES_EXPORTER_PASSWORD"} <= set(
        ROLE_PASSWORD_NAMES
    )
    assert overlay["postgres_exporter"]["environment"]["DATA_SOURCE_NAME"] == (
        "postgresql://postgres_exporter:"
        "${POSTGRES_EXPORTER_PASSWORD:?mb dev up writes the passwords}"
        "@postgres:5432/metrics_book?sslmode=disable"
    )
    # Existing format 1 project manifests retain their original container scopes.
    legacy = load_manifest(project)
    source = legacy.get("SOURCES__SHOPIFY__ACCESS_TOKEN")
    assert source is not None and source.used_by == ("jobs",)
    stack = parse_stack(stack_yml("env", warehouse="postgres"))
    applying = legacy.applying_to(stack)
    assert not any(
        s.required
        for s in applying.secrets
        if s.name
        in {
            "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
            "BENCHMARK_WAREHOUSE_DATABASE_URL",
            "BACKUP_DATABASE_URL",
            *(name for name, _ in receivers.values()),
        }
    )
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL", "postgres://warehouse:synthetic@localhost/warehouse"
    )
    monkeypatch.delenv("WAREHOUSE_DIAGNOSTICS_DATABASE_URL", raising=False)
    monkeypatch.delenv("BENCHMARK_WAREHOUSE_DATABASE_URL", raising=False)
    warehouse = load_warehouse(stack.warehouse)
    with pytest.raises(
        WarehouseError, match="WAREHOUSE_DIAGNOSTICS_DATABASE_URL is not set"
    ):
        warehouse.explain_model("select 1")
    with (
        pytest.raises(
            WarehouseError, match="BENCHMARK_WAREHOUSE_DATABASE_URL is not set"
        ),
        warehouse.benchmark_environment("00000000-0000-4000-8000-000000000001"),
    ):
        pytest.fail("missing benchmark credential must refuse before work")


def test_exporter_password_is_host_held_for_postgres_bootstrap(project: Path) -> None:
    manifest = load_manifest(project)
    password = manifest.get("POSTGRES_EXPORTER_PASSWORD")
    assert password is not None
    assert password.used_by == ("postgres",)
    assert password.held_by == "host"
    assert not password.required
    exporter = manifest.get("DATA_SOURCE_NAME")
    assert exporter is not None
    assert exporter.used_by == ("postgres_exporter",)
    assert not exporter.held_by


def test_read_by_detects_a_monitoring_key_on_cerbos(
    repo_root: Path, tmp_path: Path
) -> None:
    compose = tmp_path / "compose.yml"
    compose.write_text(
        "services:\n  cerbos:\n    environment:\n      MONITORING_API_KEY:\n"
        "  node_exporter: {}\n"
    )
    read = read_by(repo_root, (compose,))
    assert read["cerbos"] == {"MONITORING_API_KEY"}
    assert "node_exporter" in read
    manifest_file = tmp_path / "secrets.yml"
    manifest_file.write_text("")
    allowed = {s.name for s in load_manifest(tmp_path).for_container("cerbos")}
    assert read["cerbos"] - set(NOT_SECRETS) - allowed == {"MONITORING_API_KEY"}
