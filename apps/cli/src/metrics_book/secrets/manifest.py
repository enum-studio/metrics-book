"""Every secret the stack needs, by name and container. Never a value.

The core declares its own in core.yml, which ships with mb; a project declares
its own in secrets.yml.
"""

import json
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from fnmatch import fnmatchcase
from importlib import resources
from pathlib import Path

import jsonschema

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.project import ProjectError, StackConfig, parse_yaml, sync_adapters
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.project.sync_adapters import SECRET_SUFFIXES
from metrics_book.project.syncs import SyncDefinition, load_syncs
from metrics_book.project.warehouse_traits import warehouse_traits
from metrics_book.project.writes import connection_names
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.screen_hint import forbidden_word

MANIFEST_FILE = "secrets.yml"
CORE_MANIFEST = Path(__file__).with_name("core.yml")
SECRETS_DIR = "secrets"
SOPS_CONFIG = ".sops.yaml"
# The containers that start with secrets. The schema's used_by enum names the same.
ENTRYPOINT_CONTAINERS = ("api", "jobs", "serve_init", "anfra")
NATIVE_MONITORS = (
    "victoriametrics",
    "vmalert",
    "gatus",
    "postgres_exporter",
    "alertmanager",
)
NATIVE_CONTAINERS = (*NATIVE_MONITORS, "restore")
PROVIDER_CONTAINERS = (*ENTRYPOINT_CONTAINERS, *NATIVE_CONTAINERS)
# The upstream Postgres servers: the host holds their first-start passwords and
# no provider scope reaches them.
POSTGRES_SERVERS = ("postgres", "restore_sandbox")
CONTAINERS = (
    "api",
    "jobs",
    "serve_init",
    "anfra",
    "restore",
    "victoriametrics",
    "vmalert",
    "gatus",
    "postgres_exporter",
    "alertmanager",
    *POSTGRES_SERVERS,
)
# Where OpenSSL finds its settings, and the code it loads by them.
OPENSSL_NAMES = ("OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES")
# Names that change how a program loads or runs, so a manifest never gives one
# to a container: whoever can write the folder behind it would run code there.
# One list: stack/secrets/with_secrets.sh drops the same ones (between the
# RESERVED_NAMES markers in allowed_names), and a test keeps the two equal.
RESERVED_NAMES = (
    "DOCKER",
    "COMPOSE",
    "DOCKERCLI_*",
    "INFISICAL_*",
    "SOPS_*",
    "BUILDX_*",
    "XDG_*",
    "TMPDIR",
    "DOCKER_*",
    "COMPOSE_*",
    "BUILDKIT_*",
    *("NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS"),
    *("NODE_TLS_REJECT_UNAUTHORIZED", "LD_*", "DYLD_*", "PYTHON*"),
    *OPENSSL_NAMES,
    *("BASH_ENV", "ENV", "PATH", "HOME", "IFS", "TMOUT", "SHELLOPTS", "BASHOPTS"),
    *("PS4", "CDPATH", "GLOBIGNORE", "SSL_CERT_FILE", "SSL_CERT_DIR"),
    *("SSLKEYLOGFILE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"),
    *("sslkeylogfile", "http_proxy", "https_proxy", "all_proxy", "no_proxy"),
)
# Restore inputs remain core-owned even when the isolated service is inactive.
CORE_CONTROL_NAMES = (
    "BACKUP_AGE_IDENTITY",
    "RESTORE_DATABASE_URL",
    "RESTORE_ADMIN_DATABASE_URL",
    "RESTORE_REQUEST_DATABASE_URL",
)
# Project declarations cannot replace core runtime controls or Compose inputs.
PROJECT_RESERVED_NAMES = (
    # Core libpq subprocesses derive these inputs from their connection settings.
    "PG*",
    "ASTRO_TELEMETRY_DISABLED",
    "CGO_ENABLED",
    "EUID",
    "MB_ALERT_SMARTHOST",
    "MB_INFISICAL_DOMAIN",
    "MB_INFISICAL_ENV",
    "MB_INFISICAL_IDENTITY_FILE",
    "MB_INFISICAL_PROJECT_ID",
    "PNPM_HOME",
    "UV_COMPILE_BYTECODE",
    "UV_LINK_MODE",
    "UV_PROJECT_ENVIRONMENT",
    "UV_PYTHON_DOWNLOADS",
    "ALERT_EMAIL_FROM",
    "ALERT_EMAIL_SMARTHOST",
    "ALERT_EMAIL_TO",
    "ALERT_EMAIL_USERNAME",
    "ALERT_RECEIVER",
    "ALLOW_DEV_SIGN_IN",
    "ANFRA_AML_ENGINE",
    "ANFRA_CONFIG_URI",
    "ANFRA_HIDE_ERROR_CAUSES",
    "ANFRA_MEMORY",
    "ANFRA_NODE_ENV_ANFRA_AML_ENGINE",
    "ANFRA_NODE_ENV_ANFRA_WORKERS",
    "ANFRA_NODE_ENV_TMPDIR",
    "ANFRA_PROCESSES",
    "ANFRA_QUERIES_IN_FLIGHT",
    "ANFRA_QUERY_CACHE_ENABLED",
    "ANFRA_SCRATCH_MAX_BYTES",
    "ANFRA_URL",
    "BACKUP_AGE_RECIPIENT",
    "CERBOS_URL",
    "DOCS_DIR",
    "GATUS_CONFIG_PATH",
    "GIT_SHA",
    "MARTS_URI",
    "MB_BENCHMARK_WAREHOUSE_CONFIG",
    "MB_RUNNER_REQUEST_SOCKET",
    "MB_EXTERNAL_CHECK_URL",
    "MB_SEARCH_MODEL",
    "MB_SEARCH_PROVIDER",
    "MB_SECRETS_PROVIDER",
    "MICROSOFT_TENANT_ID",
    "NODE_ENV",
    # The host metrics service gets this directory from systemd.
    "CREDENTIALS_DIRECTORY",
    "NODE_TEXTFILE_DIRECTORY",
    "OIDC_ISSUER",
    "OIDC_PROVIDER_ID",
    "PORT",
    "POSTGRES_INITDB_ARGS",
    "PROJECT_ROOT",
    "PUBLIC_BASE_URL",
    "DATABASE_ALLOWED_HOSTS",
    "RESTORE_SANDBOX_URI",
    "RUNNER_SHARED_STORE_URIS",
    "SOURCES__SAMPLE_ECOMMERCE__*",
    "SPA_DIR",
    "TRAEFIK_METRICS_URL",
    "TRUSTED_PROXIES",
    "APP_ORIGINS",
    "CONNECTION_ORIGINS",
    "configAuthKey",
    "datasource_basicAuth_password",
    "deleteAuthKey",
    "flagsAuthKey",
    "forceFlushAuthKey",
    "forceMergeAuthKey",
    "httpAuth_password",
    "pprofAuthKey",
    "reloadAuthKey",
    "remoteRead_basicAuth_password",
    "remoteWrite_basicAuth_password",
    "search_resetCacheAuthKey",
    "snapshotAuthKey",
    *CORE_CONTROL_NAMES,
    *RESERVED_NAMES,
    "ALLOW_ANONYMOUS_ACCESS",
    "ANONYMOUS_DISK_PATH",
    "ANFRA_AGE_KEY_FILE",
    "API_AGE_KEY_FILE",
    "API_INFISICAL_IDENTITY_FILE",
    "JOBS_AGE_KEY_FILE",
    "SERVE_INIT_AGE_KEY_FILE",
    "RESTORE_ADMIN_PASSWORD",
    "RESTORE_DATA_CEILING_BYTES",
    "RESTORE_DISK_FLOOR_BYTES",
    "RESTORE_OWNER_PASSWORD",
    "RESTORE_TIMEOUT_SECONDS",
    "BACKUP_PATH",
    "BACKUP_URI",
    "BUILD_ARTIFACTS_URI",
    "LOAD_SCRATCH_URI",
    "BUILD_DISK_FLOOR_BYTES",
    "DUCKDB_HEADROOM_BYTES",
    "LAKE_URI",
    "LAKE_CATALOG_MAX_BYTES",
    "LOAD_SCRATCH_CEILING_BYTES",
    "MAP_TILES_MAX_BYTES",
    "REPORT_PREVIEW_API_URL",
    "REPORT_PREVIEW_ASSETS_URI",
    "KIT_PREVIEW_URI",
    # The dev overlay's mark, and how a feed's table is replaced.
    "MB_DEV_STACK",
    "DESTINATION__REPLACE_STRATEGY",
    "KIT_PREVIEW_SCRIPT_SECONDS",
    "PLAYWRIGHT_BROWSERS_PATH",
    "GATUS_URL",
    "JOBS_INFISICAL_IDENTITY_FILE",
    "LOG_LEVEL",
    "MB_ANFRA_IMAGE",
    "MB_API_BIND",
    "MB_API_IMAGE",
    "MB_API_PORT",
    "MB_CERBOS_IMAGE",
    "MB_JOBS_IMAGE",
    # The stack's budget, pins and sized limits: mb sizing's (sizing.VARIABLES).
    "MB_STACK_MEMORY",
    "MB_STACK_CPUS",
    "MB_STACK_CPU_MODE",
    "MB_JOBS_MEMORY",
    "MB_JOBS_CPUS",
    "MB_ANFRA_MEMORY",
    "MB_ANFRA_CPUS",
    "MB_API_MEMORY",
    "MB_API_CPUS",
    "MB_POSTGRES_MEMORY",
    "MB_POSTGRES_CPUS",
    "MB_CERBOS_CPUS",
    "MB_HOST_JOBS_MEMORY",
    "MB_HOST_JOBS_CPUS",
    "MB_HOST_ANFRA_MEMORY",
    "MB_HOST_ANFRA_CPUS",
    "MB_HOST_API_MEMORY",
    "MB_HOST_API_CPUS",
    "MB_HOST_POSTGRES_MEMORY",
    "MB_HOST_POSTGRES_CPUS",
    "MB_HOST_CERBOS_CPUS",
    "MB_HOST_API_QUERY_SLOTS",
    "MB_HOST_ANFRA_PROCESSES",
    "MB_HOST_POSTGRES_SHM_SIZE",
    "MB_HOST_POSTGRES_SHARED_BUFFERS",
    "MB_HOST_POSTGRES_EFFECTIVE_CACHE_SIZE",
    "MB_HOST_POSTGRES_MAINTENANCE_WORK_MEM",
    "MB_HOST_POSTGRES_WORK_MEM",
    "MB_SYNC_API_ORIGIN",
    "MB_DELIVERY_ROLES",
    # How many query limits alert previews may read: the operator's, set on the
    # api in a Compose override.
    "MB_ALERT_PREVIEW_QUERY_MULTIPLE",
    # How many tokens a person's apps may ask for in a minute, set the same way.
    "MB_APP_TOKENS_PER_MINUTE",
    # The same for all guests of an open demo together.
    "MB_APP_GUEST_TOKENS_PER_MINUTE",
    # How many record reads a person's own browser may make in a minute, likewise.
    "MB_RECORD_READS_PER_MINUTE",
    # What an app's declared reads may take, likewise: calls, keys and rows.
    *("MB_APP_READS_PER_MINUTE", "MB_APP_READ_KEYS", "MB_APP_READ_ROWS"),
    "MB_APP_SERVER_READS_PER_MINUTE",
    # How many tools of the project's own one assistant's list holds, likewise.
    "MB_ASSISTANT_TOOLS",
    # What assistants may ask of one person at once, likewise, and whether a development
    # stack lets a change of theirs happen with nobody asked.
    *("MB_ASSISTANT_REQUESTS", "MB_ASSISTANT_WRITES"),
    # What an app's work may take, likewise: calls, open pieces and messages.
    *("MB_APP_WORK_PER_MINUTE", "MB_APP_OPEN_WORK", "MB_APP_MESSAGES_PER_DAY"),
    "MB_APP_MESSAGES_PER_DAY_TOTAL",
    # The operator's caps on a public demo's reads, set the same way.
    *("MB_DEMO_PAGE_READS", "MB_DEMO_REQUESTS_PER_MINUTE"),
    "MB_DEMO_QUERIES_PER_MINUTE",
    "MB_DEMO_MIN_FREE_DISK_PERCENT",
    "SYNC_GRANT_CONSUMER_PASSWORD",
    "SYNC_RESULT_WRITER_PASSWORD",
    "MB_TEXTFILES_PATH",
    # The runner sets these for its own children: dlt's config and state
    # folders, dlt telemetry off, and the marts root it hands over.
    *("DLT_DATA_DIR", "DLT_LOCAL_DIR", "DLT_PROJECT_DIR", "RUNTIME__DLTHUB_TELEMETRY"),
    *("MB_RUN_ID", "MB_RUN_PROFILES_DIR", "DBT_SEND_ANONYMOUS_USAGE_STATS"),
    # "false" for a dbt build of no node (dbt_select.QUIET).
    "DBT_ENGINE_WARN_ERROR",
    # Keeps dbt from loading a dotenv file (dbt_profile.NO_DOTENV).
    "PYTHON_DOTENV_DISABLED",
    *("RUNNER_MARTS_FD", "RUNNER_MARTS_TRUSTED"),
    # The query monitor's settings for a warehouse child (warehouses/pipeline_child).
    "MB_WAREHOUSE_PIPELINE_*",
    # The dlt settings every load child runs with (jobs/load.configure_dlt), and
    # the JSON library dlt loads with (dlt_json).
    *("LOAD__DELETE_COMPLETED_JOBS", "LOAD__TRUNCATE_STAGING_DATASET"),
    *("NORMALIZE__WORKERS", "EXTRACT__WORKERS", "DLT_USE_JSON"),
    *("DATA_WRITER__BUFFER_MAX_ITEMS", "DATA_WRITER__FILE_MAX_BYTES"),
    # The locale, the time zone and macOS's own text encoding, which a lane and a
    # step pass to their children (lane_environment.PUBLIC,
    # context.BASE_STEP_ENVIRONMENT).
    *("LANG", "LC_ALL", "LC_CTYPE", "TZ", "__CF_USER_TEXT_ENCODING"),
    # The jobs lane guard's exec marker and the entrypoint's setup password
    # constant are core-owned; a project value must never stand in for them.
    *("MB_LANE", "MONITORING_CONFIGURATION_PLACEHOLDER"),
    # The jobs image's folder of the pinned DuckLake extension: a project value
    # would point DuckDB at extensions of its own choosing.
    "MB_DUCKDB_EXTENSION_DIR",
    # The jobs image's DuckDB allocator policy: a project value would replace
    # it in every lane and drop it from step children (docs/decisions/runner.md).
    "DUCKDB_JE_MALLOC_CONF",
    # Warehouses set these for their own dbt step.
    *(
        name
        for trait in warehouse_traits().values()
        for name in trait.fixed_environment_names + trait.dbt_secret_names
    ),
    # Sync anchors and locations come from the image and the operator only.
    *("MB_SYNC_ENABLED", "MB_SYNC_JOBS_CONTAINER", "SYNC_ACTIVATION_SHA"),
    *("SYNC_API_ORIGIN", "SYNC_BRANCH", "SYNC_DEFINITION_DIGEST", "SYNC_REPOSITORY"),
    "SYNC_STATE_URI",
    "VICTORIAMETRICS_ADMIN_KEY",
    "VICTORIAMETRICS_PASSWORD",
    "VICTORIAMETRICS_URL",
)
# The dbt profile names each warehouse fills in for its own dbt step. They pass
# the DBT_ENV_SECRET_ prefix, so a project value could stand in for the core's.
WAREHOUSE_DBT_SECRETS = tuple(
    name for trait in warehouse_traits().values() for name in trait.dbt_secret_names
)
WAREHOUSES: tuple[str, ...] = tuple(
    json.loads(
        (resources.files("metrics_book") / "schemas/stack.schema.json").read_text()
    )["properties"]["warehouse"]["properties"]["type"]["enum"]
)
# Match the credential namespaces forwarded by the warehouse child policies.
# Project pipelines can read them; resolved warehouse credentials do not use them.
DESTINATION_PREFIXES = tuple(
    f"DESTINATION__{warehouse.upper()}__CREDENTIALS__" for warehouse in WAREHOUSES
)
# A sync destination's name: one destination token without a double underscore,
# never a warehouse's nor CREDENTIALS, dlt's section for destination credentials,
# and one suffix the adapter contract defines.
SYNC_DESTINATION_NAME = re.compile(
    r"DESTINATION__(?!(?:"
    + "|".join((*(warehouse.upper() for warehouse in WAREHOUSES), "CREDENTIALS"))
    + r")__)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*__(?:"
    + "|".join(SECRET_SUFFIXES)
    + ")"
)
# The sign-in options stack.yml's sign_in.providers may declare, and the client
# each one needs. Without the block every option applies, as before it existed.
SIGN_IN_CLIENTS: Mapping[str, tuple[str, str]] = {
    provider: (f"{provider.upper()}_CLIENT_ID", f"{provider.upper()}_CLIENT_SECRET")
    for provider in ("google", "microsoft", "oidc")
}
# The stack.yml settings an only_when in core.yml can name. A list setting
# applies a secret when any of its values is among the secret's.
STACK_SETTINGS: Mapping[str, Callable[[StackConfig], str | tuple[str, ...]]] = {
    "warehouse.type": lambda stack: stack.warehouse.type,
    "secrets.provider": lambda stack: stack.secrets_provider,
    "search.provider": lambda stack: stack.search_provider,
    "ask_in_search.provider": lambda stack: stack.ask_provider,
    "sign_in.providers": lambda stack: (
        tuple(SIGN_IN_CLIENTS)
        if stack.sign_in_providers is None
        else stack.sign_in_providers
    ),
}


class ManifestNameError(SecretsError):
    def __init__(
        self,
        path: Path,
        number: int,
        rule: str,
        *,
        name: str | None = None,
        field: str = "name",
        suggestion: str = "",
    ) -> None:
        self.refusal = Refusal(
            codes.SECRETS_REFUSED,
            f"{path.name}[{number - 1}].{field}",
            name,
            rule,
            suggestion
            or (
                "Set used_by: [jobs]; project credentials belong to jobs alone."
                if field == "used_by"
                else "Remove this entry; core settings belong in the operator's "
                "service environment in a Compose override outside the project, "
                "never project secrets.yml."
            ),
        )
        super().__init__(f"{path}: item {number}, field {field}: {rule}.")


@dataclass(frozen=True)
class SecretSpec:
    name: str
    used_by: tuple[str, ...]
    description: str
    required: bool
    rotate_days: int
    # Empty for a secret every project needs; else the stack.yml settings, each
    # with the values for which it applies.
    only_when: tuple[tuple[str, tuple[str, ...]], ...] = ()
    # Containers of used_by that also get it when these settings hold, whatever
    # only_when says: the others never hold a key they would not use.
    also_when: tuple[tuple[str, tuple[tuple[str, tuple[str, ...]], ...]], ...] = ()
    # Each container in used_by holds its own value, and no two the same.
    per_container: bool = False
    # "host": the host supplies the value through its reviewed startup mapping,
    # never a provider folder or mb secrets set, and never through the
    # names file that tells the entrypoint what to pass its command.
    held_by: str = ""
    # Whether core.yml declares it; mb secrets run never hands such a name to a command.
    core: bool = False
    # Where the person finds the value: a URL or a sentence.
    how_to_get: str = ""
    # A regular expression the value must match.
    format: str = ""
    # The number of random bytes mb makes the value of; 0 for a name a person sets.
    generate: int = 0
    # False: mb's hint is the value's length only.
    show_hint: bool = True
    # `hint: last4`: the container's report may hold the last four characters.
    last4: bool = False
    # Settings, not secrets: the runner redacts any other value of this name.
    plain_values: tuple[str, ...] = ()
    # What a core secret is for; empty for a project's own.
    area: str = ""

    def containers(self, stack: StackConfig) -> tuple[str, ...]:
        """The containers of used_by that start with it for this stack.yml."""
        everywhere = _holds(self.only_when, stack)
        also = dict(self.also_when)
        return tuple(
            container
            for container in self.used_by
            if everywhere or (container in also and _holds(also[container], stack))
        )

    def applies_to(self, stack: StackConfig) -> bool:
        return bool(self.containers(stack))


def _holds(
    conditions: tuple[tuple[str, tuple[str, ...]], ...], stack: StackConfig
) -> bool:
    return all(
        not set(
            (found,)
            if isinstance(found := STACK_SETTINGS[setting](stack), str)
            else found
        ).isdisjoint(values)
        for setting, values in conditions
    )


@dataclass(frozen=True)
class SecretsManifest:
    secrets: tuple[SecretSpec, ...]

    def get(self, name: str) -> SecretSpec | None:
        return next((secret for secret in self.secrets if secret.name == name), None)

    def for_container(self, container: str) -> tuple[SecretSpec, ...]:
        return tuple(secret for secret in self.secrets if container in secret.used_by)

    def environment_names(self, container: str) -> tuple[str, ...]:
        return tuple(
            secret.name
            for secret in self.for_container(container)
            if not secret.held_by
        )

    def applying_to(self, stack: StackConfig) -> "SecretsManifest":
        """What this stack.yml needs, each secret with the containers it is for."""
        return SecretsManifest(
            tuple(
                replace(secret, used_by=containers)
                for secret in self.secrets
                if (containers := secret.containers(stack))
            )
        )


# PyYAML quotes the name of an alias or a tag it does not know, and an unquoted
# value that starts with * or ! reads as one.
QUOTED_BY_YAML = re.compile(r"(?<=alias |e tag |andle )'.*'", re.DOTALL)


def read_yaml(path: Path) -> object:
    """Parses a YAML file with the project's strict loader, and on a refusal names
    only the file and the line.

    The refusal quotes no value, which matters in a file that
    should hold no value: a pasted one would sit exactly on the offending line.
    The raise comes after the except block, so the error carries no context.
    """
    try:
        return parse_yaml(str(path), path.read_text(newline=""))
    except ProjectError as error:
        refusal = QUOTED_BY_YAML.sub("which this file may not use", str(error))
    except UnicodeError:
        refusal = f"{path} is not UTF-8 text."
    raise SecretsError(refusal)


def load_manifest(project_root: Path) -> SecretsManifest:
    """The core's secrets from core.yml and the project's from secrets.yml."""
    path = project_root / MANIFEST_FILE
    if not path.is_file():
        raise SecretsError(
            f"{path} is missing. It lists the project's own secrets, by name."
        )
    project = read_entries(path)
    core = read_entries(CORE_MANIFEST, core=True)
    core_names = {secret.name for secret in core}
    declared_names: tuple[str, ...] = ()
    syncs: tuple[SyncDefinition, ...] | None = None
    if any(SYNC_DESTINATION_NAME.fullmatch(secret.name) for secret in project):
        syncs = load_syncs(project_root)
        declared_names = sync_names(syncs)
    if any(secret.name.startswith("CONNECTION__") for secret in project):
        declared_names += connection_names(project_root)
    if any(secret.name.startswith("NOTIFY__") for secret in project):
        stack = read_yaml(project_root / "stack.yml")
        settings = stack.get("notifications", {}) if isinstance(stack, dict) else {}
        declared_names += tuple(
            name
            for channel, name in NOTIFICATION_SECRET_NAMES.items()
            if settings.get(channel) is True
        )
    for number, secret in enumerate(project, start=1):
        if set(secret.used_by) & {*NATIVE_CONTAINERS, *POSTGRES_SERVERS}:
            raise ManifestNameError(
                path,
                number,
                "native monitors and Postgres accept only core secrets; "
                "project secrets must have used_by: [jobs] exactly",
                name=secret.name,
                field="used_by",
            )
        for core_only in (
            "only_when",
            "also_when",
            "per_container",
            "held_by",
            "area",
        ):
            if getattr(secret, core_only):
                raise SecretsError(
                    f"{path}: item {number}: {core_only} is for the core's own "
                    "secrets in core.yml, never a project's."
                )
        if secret.name in core_names:
            raise SecretsError(
                f"{path}: the core declares {secret.name} and mb ships it; "
                "take it out of this file."
            )
        field = "name"
        rule = (
            "project names need a nonempty SOURCES__ or DBT_ENV_SECRET_ suffix, "
            "or DESTINATION__<supported warehouse>__CREDENTIALS__<name>, "
            "or a name a sync or connection declares, "
            "or the signing key of an app that an action sends to"
        )
        suggestion = ""
        if secret.name.startswith("SOURCES__SAMPLE_ECOMMERCE__"):
            rule = "the core reserves this pipeline setting"
        elif secret.name in declared_names or any(
            secret.name.startswith(prefix) and len(secret.name) > len(prefix)
            for prefix in ("SOURCES__", "DBT_ENV_SECRET_", *DESTINATION_PREFIXES)
        ):
            if secret.used_by == ("jobs",):
                continue
            field = "used_by"
            rule = "project secrets must have used_by: [jobs] exactly"
        elif SYNC_DESTINATION_NAME.fullmatch(secret.name):
            rule = "a sync destination name must be one a sync's "
            rule += "destination.secret_names in syncs.yml declares"
            suggestion = (
                "Add a sync to syncs.yml whose destination.secret_names lists "
                "this name."
            )
        elif secret.name.startswith("CONNECTION__"):
            rule = (
                "a connection secret name must be declared by that connection, or be "
                "CONNECTION__<APP>__SIGNING_KEY of an app that an action sends to"
            )
            suggestion = (
                "Declare this name in connections/<name>.yml secret_names, or add the "
                "action whose target is the app."
            )
        raise ManifestNameError(
            path, number, rule, name=secret.name, field=field, suggestion=suggestion
        )
    syncs_enabled = bool(load_syncs(project_root) if syncs is None else syncs)
    stack_path = project_root / "stack.yml"
    stack_document = read_yaml(stack_path) if stack_path.is_file() else {}
    notifications = (
        stack_document.get("notifications", {})
        if isinstance(stack_document, dict)
        else {}
    )
    notifications_enabled = isinstance(notifications, dict) and any(
        notifications.get(channel) is True for channel in NOTIFICATION_SECRET_NAMES
    )
    required: set[str] = set()
    # A declared sign-in option needs its client: the api refuses to start without it.
    sign_in = (
        stack_document.get("sign_in") if isinstance(stack_document, dict) else None
    )
    if isinstance(sign_in, dict) and isinstance(sign_in.get("providers"), list):
        required.update(
            name
            for provider in sign_in["providers"]
            for name in SIGN_IN_CLIENTS.get(provider, ())
        )
    if syncs_enabled or has_connection_actions(project_root) or notifications_enabled:
        required.add("SYNC_GRANT_DATABASE_URL")
    if syncs_enabled:
        required.add("SYNC_RESULT_WRITER_DATABASE_URL")
    core = tuple(
        replace(secret, required=True) if secret.name in required else secret
        for secret in core
    )
    return SecretsManifest(core + project)


def sync_names(syncs: tuple[SyncDefinition, ...]) -> tuple[str, ...]:
    names: list[str] = []
    for sync in syncs:
        sync_adapters.registered_adapter(
            sync.destination.adapter, sync_adapters.ADAPTERS
        )
        names.extend(
            name
            for name in sync.destination.secret_names
            if SYNC_DESTINATION_NAME.fullmatch(name)
        )
    return tuple(names)


def read_entries(path: Path, *, core: bool = False) -> tuple[SecretSpec, ...]:
    document = read_yaml(path)
    # Only an empty file needs no secrets yet; {} or false is a manifest written
    # wrongly. The value is not quoted: a pasted secret could be all the file holds.
    if document is None:
        document = []
    elif not isinstance(document, list):
        raise SecretsError(
            f"{path}: the file must be a list of secrets, one entry for each name."
        )
    schema = json.loads(
        resources.files("metrics_book.secrets").joinpath("schema.json").read_text()
    )
    name_pattern = schema["items"]["properties"]["name"]["pattern"]
    for number, entry in enumerate(document, start=1):
        if not isinstance(entry, Mapping):
            continue
        name = entry.get("name")
        if isinstance(name, str):
            # Lowercase transport names get the same reserved-name refusal.
            # A pasted assignment is malformed and must never be quoted.
            if not re.fullmatch(name_pattern, name, flags=re.IGNORECASE | re.ASCII):
                raise ManifestNameError(
                    path, number, f"fails the pattern rule {json.dumps(name_pattern)}"
                )
            if not core and re.fullmatch(
                r"WAREHOUSE_[A-Z0-9]+_READER_(CREDENTIALS_JSON|PRIVATE_KEY)", name
            ):
                raise ManifestNameError(
                    path, number, "reader credential names belong to core.yml only"
                )
            if not core and name in WAREHOUSE_DBT_SECRETS:
                raise ManifestNameError(
                    path,
                    number,
                    "a warehouse supplies this dbt profile credential",
                    name=name,
                )
            patterns = RESERVED_NAMES if core else PROJECT_RESERVED_NAMES
            for pattern in patterns:
                if fnmatchcase(name, pattern) and not (
                    core and entry.get("held_by") == "host"
                ):
                    rule = (
                        f"reserved pattern {pattern} changes how a program "
                        "loads or runs"
                    )
                    if name in CORE_CONTROL_NAMES:
                        rule += f"; the core declares {name} for restore alone"
                    raise ManifestNameError(
                        path,
                        number,
                        rule,
                        # The rule names a reserved one, and its refusal says no more.
                        # OpenSSL's are the operator's to set, which it does say.
                        name=None
                        if pattern in RESERVED_NAMES and pattern not in OPENSSL_NAMES
                        else name,
                    )
    error = jsonschema.exceptions.best_match(
        jsonschema.Draft202012Validator(schema).iter_errors(document)
    )
    if error is not None:
        raise SecretsError(f"{path}: {describe(error)}")

    secrets = tuple(
        SecretSpec(
            name=entry["name"],
            used_by=tuple(entry["used_by"]),
            description=entry["description"],
            required=entry["required"],
            rotate_days=entry["rotate_days"],
            only_when=tuple(
                (setting, tuple(values))
                for setting, values in entry.get("only_when", {}).items()
            ),
            also_when=tuple(
                (
                    container,
                    tuple((name, tuple(found)) for name, found in settings.items()),
                )
                for container, settings in entry.get("also_when", {}).items()
            ),
            per_container=entry.get("per_container", False),
            held_by=entry.get("held_by", ""),
            core=core,
            how_to_get=entry.get("how_to_get", ""),
            format=entry.get("format", ""),
            generate=entry.get("generate", 0),
            show_hint=entry.get("hint") != "none",
            last4=entry.get("hint") == "last4",
            plain_values=tuple(entry.get("plain_values", ())),
            area=entry.get("area", ""),
        )
        for entry in document
    )
    for number, secret in enumerate(secrets, start=1):
        try:
            re.compile(secret.format)
        except re.error as broken:
            # Not the pattern's text: a value pasted into the field would be in it.
            raise SecretsError(
                f"{path}: item {number}, field format: not a regular expression "
                f"({broken.msg})."
            ) from None
        if secret.last4 and (word := forbidden_word(secret.name)):
            raise ManifestNameError(
                path,
                number,
                f"last4 is for a token a vendor generated, and {word} in the name "
                "says the value is a password, a login, a key file or an address",
                name=secret.name,
                field="hint",
                suggestion="Remove hint: last4 from this entry.",
            )
        if secret.plain_values:
            if not secret.name.startswith("SOURCES__"):
                rule = "plain_values is for a SOURCES__ name, a pipeline's own setting"
            elif secret.last4 or not secret.show_hint:
                rule = "hint is for a secret, and plain_values says this is a setting"
            elif secret.generate:
                rule = (
                    "generate is for a secret, and plain_values says this is a setting"
                )
            else:
                continue
            raise ManifestNameError(
                path,
                number,
                rule,
                name=secret.name,
                field="plain_values",
                suggestion="Remove plain_values from an entry that holds a secret; "
                "on a setting, keep plain_values and remove hint and generate.",
            )
    names = [secret.name for secret in secrets]
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        raise SecretsError(f"{path} lists {', '.join(duplicates)} more than once.")
    return secrets


def describe(error: jsonschema.ValidationError) -> str:
    """Where the schema failed and which rule, never the offending value.

    jsonschema's own message quotes the value, and a value in secrets.yml may be
    a secret pasted into the wrong file.
    """
    location = "".join(
        f" item {part + 1}" if isinstance(part, int) else f", field {part}"
        for part in error.absolute_path
    ).strip(" ,")
    if error.validator == "additionalProperties":
        allowed = set(error.schema.get("properties", {}))
        unexpected = sorted(set(error.instance) - allowed)
        rule = (
            f"unexpected field {', '.join(unexpected)}; "
            "a secret's value never goes here"
        )
    elif error.validator == "required":
        rule = f"missing one of {', '.join(error.validator_value)}"
    else:
        rule = f"fails the {error.validator} rule {json.dumps(error.validator_value)}"
    return f"{location or 'the file'}: {rule}."
