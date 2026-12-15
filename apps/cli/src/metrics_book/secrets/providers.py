"""Where secret values live, and how a process starts with them in its environment."""

import hashlib
import json
import os
import re
import subprocess
import tempfile
import threading
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from datetime import datetime
from pathlib import Path
from typing import Protocol

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import STACK_FILE, Project, parse_yaml
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.keys import OPERATOR, default_keys_dir
from metrics_book.secrets.manifest import (
    CONTAINERS,
    NATIVE_CONTAINERS,
    NATIVE_MONITORS,
    SECRETS_DIR,
    SOPS_CONFIG,
    SecretsManifest,
    read_yaml,
)
from metrics_book.secrets.redact import redact


class SecretsProvider(Protocol):
    def names(self, container: str) -> set[str]:
        """The names the container has a value for. Never returns a value."""
        ...

    def set(self, container: str, name: str, value: str) -> None: ...

    def reveal(self, container: str, name: str) -> str:
        """The container's value, for mb secrets copy, run and the hints, and nothing
        else. It never logs, and nothing it returns is printed."""
        ...

    def set_at(self, container: str, name: str) -> datetime | None:
        """When the value was last written, where the provider records it."""
        ...

    def digest(self, container: str, name: str) -> str:
        """A SHA-256 of the container's value, to compare two without showing one."""
        ...


def checked(container: str) -> str:
    # The container names a file, so nothing but a known one gets near a path.
    if container not in CONTAINERS:
        raise SecretsError(f"The container must be one of {', '.join(CONTAINERS)}.")
    return container


def _compose_launch_argv(
    project_root: Path,
    containers: Sequence[str],
    *,
    dry_run: bool = False,
    project_name: str | None = None,
    model: Path | None = None,
) -> list[str]:
    if not isinstance(project_root, Path) or not project_root.is_dir():
        raise SecretsError("Give an existing project root, never a caller command.")
    # The installed core owns this model. Project .env and compose files cannot
    # select another model or redirect this reviewed host command.
    from metrics_book.assets import ASSETS
    from metrics_book.dev.identity import derive_dev_identity

    return [
        "docker",
        "compose",
        "--env-file",
        "/dev/null",
        "--project-directory",
        str(project_root.resolve()),
        "--project-name",
        project_name or derive_dev_identity(project_root).project_name,
        "--file",
        str(model or ASSETS / "compose.yml"),
        *(["--dry-run"] if dry_run else []),
        "up",
        "--detach",
        "--no-deps",
        *containers,
    ]


def exec_internal_argv(
    manifest: SecretsManifest,
    project: Project,
    container: str,
    folder: Mapping[str, str],
    model: Path,
    *,
    environment: Mapping[str, str] | None = None,
) -> list[str]:
    check_internal_scope(manifest, container, folder)
    from metrics_book.monitoring_paths import RUNTIME

    runtime = project.root / RUNTIME
    volume = None
    if container in NATIVE_MONITORS:
        from metrics_book.secrets.runtime import prepare, snapshot

        volume, payload = snapshot(project.root, project.stack.name, container)
        if environment is not None and volume is not None:
            prepare(volume, payload, environment)
    model.write_text(
        yaml.safe_dump(internal_model(container, runtime, volume), sort_keys=False)
    )
    argv = _compose_launch_argv(
        project.root, (container,), project_name=project.stack.name, model=model
    )
    if container == "serve_init":
        argv[-4:] = [
            "up",
            "--no-deps",
            "--exit-code-from",
            container,
            container,
        ]
    return argv


def check_internal_scope(
    manifest: SecretsManifest, container: str, folder: Mapping[str, str]
) -> None:
    specs = manifest.for_container(container)
    if container in NATIVE_CONTAINERS and any(not s.core for s in specs):
        raise SecretsError("Native containers accept only core manifest names.")
    allowed = {s.name for s in specs if not s.held_by}
    unknown = set(folder) - allowed
    if unknown:
        raise refuse(
            codes.SECRETS_REFUSED,
            f"The {container} provider scope contains names outside its manifest.",
            field=f"{container}.unknown",
            value=len(unknown),
            suggestion="Run mb secrets check and remove undeclared folder names.",
        )


def internal_model(
    container: str, runtime: Path, volume_name: str | None = None
) -> dict[str, object]:
    from metrics_book.assets import ASSETS

    core = yaml.safe_load((ASSETS / "compose.yml").read_text())
    if container in NATIVE_CONTAINERS:
        service = core["services"][container]
        service.pop("depends_on", None)
        if volume_name:
            service.setdefault("labels", {})["io.metricsbook.monitoring_runtime"] = (
                volume_name
            )
            service["volumes"] = [
                v for v in service.get("volumes", []) if v["type"] != "bind"
            ] + [
                {
                    "type": "volume",
                    "source": "monitoring_runtime",
                    "target": "/config",
                    "read_only": True,
                    "volume": {"nocopy": True},
                }
            ]
            core["volumes"]["monitoring_runtime"] = {
                "external": True,
                "name": volume_name,
            }
        return {**core, "services": {str(container): service}}
    services = {name: core["services"][name] for name in ("anfra", "serve_init")}
    for service in services.values():
        service.pop("depends_on")
    services["anfra"]["environment"]["PGPASSWORD"] = None
    services["serve_init"]["environment"]["WAREHOUSE_READER_DATABASE_URL"] = None
    return {
        "services": services,
        "networks": {
            name: core["networks"][name] for name in ("query", "warehouse", "data")
        },
        "volumes": {
            name: core["volumes"][name]
            for name in ("marts", "anfra_config", "anfra_scratch")
        },
    }


def launch_refusal(rule: str, field: str, state: str) -> RefusalError:
    return refuse(
        codes.SECRETS_REFUSED,
        rule,
        field=field,
        value=state,
        suggestion="Repair the reported input, then run mb secrets check and retry "
        "mb secrets start for the selected container.",
    )


def require_serving_init(argv: Sequence[str], environment: Mapping[str, str]) -> None:
    try:
        result = subprocess.run(
            [
                *argv[:-4],
                "ps",
                "--all",
                "--format",
                "{{.State}} {{.ExitCode}} {{.Image}}",
                "serve_init",
            ],
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            encoding="utf-8",
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired, UnicodeError):
        raise launch_refusal(
            "Could not check the serving initializer.", "serve_init.state", "unreadable"
        ) from None
    if (
        result.returncode
        or result.stdout.strip() != f"exited 0 {environment.get('MB_JOBS_IMAGE', '')}"
    ):
        raise launch_refusal(
            "serve_init must have exited 0 on the selected MB_JOBS_IMAGE "
            "before anfra starts.",
            "serve_init.state",
            "not_ready",
        )


class SopsProvider:
    """One file per container, secrets/<container>.enc.yaml, encrypted with age.

    sops leaves the keys of a file in the clear and encrypts the values, so the
    names are read without decrypting anything.
    """

    def __init__(self, project_root: Path, age_key_file: Path) -> None:
        self.project_root = project_root
        self.age_key_file = age_key_file

    def file(self, container: str) -> Path:
        return self.project_root / SECRETS_DIR / f"{checked(container)}.enc.yaml"

    def names(self, container: str) -> set[str]:
        path = self.file(container)
        if not path.exists():
            return set()
        document = read_yaml(path)
        if not isinstance(document, dict) or "sops" not in document:
            raise SecretsError(f"{path} is not a file sops encrypted.")
        keys = tuple(key for key in document if key != "sops")
        names = {key for key in keys if isinstance(key, str)}
        metadata = document["sops"]
        if not isinstance(metadata, dict) or set(metadata) - {
            "age",
            "lastmodified",
            "mac",
            "unencrypted_suffix",
            "version",
        }:
            rule = (
                "unsupported sops metadata; only the project's age metadata is allowed"
            )
        elif metadata.get("unencrypted_suffix") != "_unencrypted":
            rule = "unencrypted_suffix must be _unencrypted"
        elif any(
            not isinstance(key, str)
            or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key)
            or key.lower() in {"true", "false", "null"}
            for key in keys
        ):
            rule = "invalid stored name; keys must be plain ASCII environment names"
        else:
            return names
        raise refuse(
            codes.SECRETS_REFUSED,
            rule,
            field=f"secrets/{container}.enc.yaml",
            suggestion=f"Restore secrets/{container}.enc.yaml from a trusted commit "
            "and run mb secrets check again.",
        )

    def prepare_write(self, container: str) -> None:
        path = self.file(container)
        config = self.project_root / SECRETS_DIR / SOPS_CONFIG
        if not path.is_file() or not config.is_file():
            raise refuse(
                codes.SECRETS_REFUSED,
                "The encrypted file and its creation rules must already exist.",
                field=f"secrets/{container}.enc.yaml",
                suggestion="Run mb secrets init on a reviewed commit, then set "
                "the value again.",
            )
        self.names(container)

    def set(self, container: str, name: str, value: str) -> None:
        """Writes the value through sops' stdin, so it is never in argv or on disk."""
        self.prepare_write(container)
        path = self.file(container)
        self.sops(
            ["set", "--value-stdin", str(path), f"[{json.dumps(name)}]"],
            stdin=json.dumps(value),
            value=value,
        )

    def reveal(self, container: str, name: str) -> str:
        return self.sops(
            [
                "decrypt",
                "--extract",
                f"[{json.dumps(name)}]",
                str(self.file(container)),
            ],
            stdin="",
            value="",
        )

    def digest(self, container: str, name: str) -> str:
        return hashlib.sha256(self.reveal(container, name).encode()).hexdigest()

    def set_at(self, container: str, name: str) -> datetime | None:
        """The last commit that touched the name's line in the container's file.

        sops writes a fresh ciphertext whenever the file is saved, so a commit that
        changed any value in it counts: the date can be later than the value's, never
        earlier. None when the file has no commit yet, as before the first commit.
        """
        path = self.file(container)
        completed = subprocess.run(
            ["git", "log", "-1", "--format=%cI", f"-G^{name}:", "--", str(path)],
            cwd=self.project_root,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        )
        stamp = completed.stdout.strip()
        return (
            datetime.fromisoformat(stamp)
            if completed.returncode == 0 and stamp
            else None
        )

    def sops(self, arguments: Sequence[str], *, stdin: str, value: str) -> str:
        try:
            completed = subprocess.run(
                ["sops", *arguments],
                input=stdin,
                capture_output=True,
                text=True,
                env={**os.environ, "SOPS_AGE_KEY_FILE": str(self.age_key_file)},
                check=False,
            )
        except FileNotFoundError:
            raise SecretsError("sops is not installed.") from None
        if completed.returncode != 0:
            if is_sops_mac_failure(completed.returncode, completed.stderr):
                raise SecretsError(SOPS_MAC_FAILURE)
            raise SecretsError(
                f"sops failed: {redact(completed.stderr.strip(), [value])}"
            )
        return completed.stdout


# sops' exit code for a failed integrity check.
SOPS_MAC_EXIT = 51
# Its error carries a digest of the plaintext values, which a repository writer
# could test guesses against, so none of its text is kept. with_secrets.sh says
# the same.
SOPS_MAC_FAILURE = (
    "sops failed: the file does not match its integrity check. "
    "Restore it from a trusted commit."
)


def is_sops_mac_failure(returncode: int, stderr: str) -> bool:
    return returncode == SOPS_MAC_EXIT or bool(
        re.search(r"mac mismatch|data integrity|computed", stderr, re.IGNORECASE)
    )


class EnvProvider:
    """Whatever runs the containers sets their variables; this provider stores nothing.

    It sees only the environment of the process it runs in, which is the
    container's own when it runs inside one.
    """

    def __init__(self, environ: Mapping[str, str]) -> None:
        self.environ = environ

    def names(self, container: str) -> set[str]:
        checked(container)
        return {name for name, value in self.environ.items() if value}

    def set(self, container: str, name: str, value: str) -> None:
        raise SecretsError(
            f"The env provider stores nothing. Set {name} in whatever starts the "
            f"{checked(container)} container: Dokploy, Kubernetes, op run, a Vault "
            "or OpenBao agent."
        )

    def reveal(self, container: str, name: str) -> str:
        checked(container)
        value = self.environ.get(name)
        if not value:
            raise SecretsError(f"{name} is not in this process's environment.")
        return value

    def set_at(self, container: str, name: str) -> datetime | None:
        return None

    def digest(self, container: str, name: str) -> str:
        raise SecretsError(
            f"The env provider sees one environment, this process's, so it cannot "
            f"tell {checked(container)}'s {name} from another container's."
        )


class InfisicalProvider:
    """A folder per container, /<container>, in one Infisical project and environment.

    mb runs the CLI as whoever is signed in to it here. A value goes in through a
    named pipe and comes back only into memory, never into argv or a log. Signed
    in as a person, though, the CLI keeps an encrypted backup of each folder it
    reads in ~/.infisical/secrets-backup.
    """

    def __init__(self, project_id: str, environment: str, domain: str) -> None:
        self.project_id = project_id
        self.environment = environment
        self.domain = domain

    def check_domain(self) -> None:
        expected = os.environ.get("MB_INFISICAL_DOMAIN")
        if not expected or expected != self.domain:
            raise refuse(
                codes.SECRETS_REFUSED,
                "Infisical domain must match the independent host setting.",
                field="MB_INFISICAL_DOMAIN",
                value="missing" if not expected else "mismatch",
                suggestion="Set MB_INFISICAL_DOMAIN as a reviewed literal outside the "
                "project. Never derive it from the checkout. Retry mb secrets "
                "or mb build.",
            )

    def scope(self, container: str) -> list[str]:
        # The domain is always given: without one the CLI takes it from a
        # .infisical.yaml or .infisical.json in the working directory, and sends
        # the credentials wherever that names.
        return [
            *("--projectId", self.project_id, "--env", self.environment),
            *("--path", f"/{checked(container)}", "--domain", self.domain),
        ]

    def names(self, container: str) -> set[str]:
        listed = self.infisical(
            ["secrets", *self.scope(container), *READ_SHARED, "--output", "json"],
            value="",
        )
        names = secret_keys(listed)
        if names is None:
            raise SecretsError("infisical secrets answered with a list mb cannot read.")
        return names

    def set(self, container: str, name: str, value: str) -> None:
        with value_pipe(value) as pipe:
            given = [f"{name}=@{pipe}", *self.scope(container), "--type", "shared"]
            self.infisical(["secrets", "set", *given], value=value)

    def reveal(self, container: str, name: str) -> str:
        value = self.infisical(
            ["secrets", "get", name, "--plain", *self.scope(container), *READ_SHARED],
            value="",
        )
        # --plain ends each value with a newline of its own.
        return value.removesuffix("\n")

    def set_at(self, container: str, name: str) -> datetime | None:
        # Not read: whether the CLI's listing carries a date at all is untested
        # against a live server.
        return None

    def digest(self, container: str, name: str) -> str:
        return hashlib.sha256(self.reveal(container, name).encode()).hexdigest()

    def launch_folder(self, container: str) -> dict[str, str]:
        token = self.infisical(
            [
                "login",
                "--method=universal-auth",
                "--plain",
                "--silent",
                "--domain",
                self.domain,
            ],
            value="",
            private=True,
        ).strip()
        if not token or "\0" in token:
            raise launch_refusal(
                "Infisical launch authentication returned no usable token.",
                "infisical.authentication",
                "unusable",
            )
        exported = self.infisical(
            ["export", *self.scope(container), "--format=json"],
            token=token,
            private=True,
        )
        try:
            entries = json.loads(exported)
        except (ValueError, RecursionError, UnicodeError):
            raise launch_refusal(
                "Infisical returned an unreadable launch folder.",
                "infisical.folder",
                "unreadable",
            ) from None
        if entries is None:
            entries = []
        if not isinstance(entries, list) or any(
            not isinstance(entry, dict)
            or not isinstance(entry.get("key"), str)
            or not isinstance(entry.get("value"), str)
            or "\0" in entry["value"]
            for entry in entries
        ):
            raise launch_refusal(
                "Infisical returned an unreadable launch folder.",
                "infisical.folder",
                "unreadable",
            )
        folder = {entry["key"]: entry["value"] for entry in entries}
        try:
            for value in folder.values():
                value.encode()
        except UnicodeError:
            raise launch_refusal(
                "Infisical returned an unreadable launch value.",
                "infisical.value",
                "unreadable",
            ) from None
        return folder

    def infisical(
        self,
        arguments: Sequence[str],
        *,
        value: str = "",
        token: str | None = None,
        private: bool = False,
    ) -> str:
        self.check_domain()
        environment = {
            name: contents
            for name, contents in os.environ.items()
            if (token is None or not name.startswith("INFISICAL_"))
            and (not private or name != "INFISICAL_TOKEN")
        }
        if token is not None:
            environment["INFISICAL_TOKEN"] = token
        try:
            with tempfile.TemporaryDirectory(prefix="mb-infisical-") as directory:
                completed = subprocess.run(
                    ["infisical", *arguments, *CLI_FLAGS],
                    cwd=directory,
                    env={**environment, "INFISICAL_DISABLE_UPDATE_CHECK": "true"},
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    encoding="utf-8",
                    check=False,
                    timeout=INFISICAL_TIMEOUT_SECONDS,
                )
        except UnicodeError:
            if private:
                raise launch_refusal(
                    "Infisical returned unreadable authentication output."
                    if arguments[0] == "login"
                    else "Infisical returned an unreadable launch folder.",
                    f"infisical.{arguments[0]}",
                    "unreadable",
                ) from None
            raise SecretsError("Infisical returned unreadable output.") from None
        except (FileNotFoundError, subprocess.TimeoutExpired) as error:
            state = "missing" if isinstance(error, FileNotFoundError) else "timeout"
            rule = (
                "infisical is not installed."
                if state == "missing"
                else "Infisical did not finish within "
                f"{INFISICAL_TIMEOUT_SECONDS} seconds."
            )
            if private:
                raise launch_refusal(rule, f"infisical.{arguments[0]}", state) from None
            raise SecretsError(rule) from None
        if completed.returncode != 0:
            if private:
                raise launch_refusal(
                    "Infisical launch authentication or export failed.",
                    f"infisical.{arguments[0]}",
                    "failed",
                )
            raise SecretsError(
                f"infisical failed: {redact(completed.stderr.strip(), [value])}"
            )
        return completed.stdout


# On every call: no telemetry, and the log level stated. The update check is
# turned off in the environment (INFISICAL_DISABLE_UPDATE_CHECK=true).
INFISICAL_TIMEOUT_SECONDS = 300
CLI_FLAGS = ("--telemetry=false", "-l", "info")

# What the containers get: a person's own override of a name would hide it.
READ_SHARED = ("--secret-overriding=false",)


def secret_keys(listed: str) -> set[str] | None:
    """The keys of infisical secrets --output json, dropping each value; None for
    another shape, raised by the caller so no error has the text as its context.
    """
    try:
        secrets = json.loads(listed)
    except json.JSONDecodeError:
        return None
    # The CLI writes null for a folder with nothing in it.
    entries = [] if secrets is None else secrets
    if not isinstance(entries, list) or not all(
        isinstance(entry, dict) and isinstance(entry.get("secretKey"), str)
        for entry in entries
    ):
        return None
    return {entry["secretKey"] for entry in entries}


@contextmanager
def value_pipe(value: str) -> Iterator[Path]:
    """A pipe, mode 0600 in a 0700 directory removed after, that gives value to its
    first reader; the value is only ever in its kernel buffer, never on disk."""
    failed: list[bool] = []

    def write(pipe: Path) -> None:
        try:
            pipe.write_text(value, encoding="utf-8")
        except (OSError, UnicodeError):
            # Raised below as a sentence: the exception's text may hold the value.
            failed.append(True)

    with tempfile.TemporaryDirectory(prefix="mb-secret-") as directory:
        pipe = Path(directory) / "value"
        os.mkfifo(pipe, 0o600)
        writer = threading.Thread(target=write, args=(pipe,), daemon=True)
        writer.start()
        try:
            yield pipe
        finally:
            # If the CLI never read the pipe, or not to its end, the writer still
            # waits; a read end held open here until it is done lets it finish.
            # What that read end gets is what the CLI never took.
            reader = os.open(pipe, os.O_RDONLY | os.O_NONBLOCK)
            while True:
                done = not writer.is_alive()
                with suppress(BlockingIOError):
                    while os.read(reader, 65536):
                        failed.append(True)
                if done:
                    break
                writer.join(0.01)
            os.close(reader)
    if failed:
        raise SecretsError("The value could not be written to the infisical CLI.")


def provider_for(project: Project) -> SecretsProvider:
    """The provider stack.yml names.

    sops decrypts and encrypts with the operator's key from mb secrets init,
    unless SOPS_AGE_KEY_FILE names another.
    """
    provider = project.stack.secrets_provider
    if provider == "sops":
        key_file = os.environ.get("SOPS_AGE_KEY_FILE")
        return SopsProvider(
            project.root,
            Path(key_file)
            if key_file
            else default_keys_dir(project.stack.name) / f"{OPERATOR}.key",
        )
    if provider == "env":
        return EnvProvider(os.environ)
    if provider == "infisical":
        return infisical_provider(project)
    raise SecretsError(
        f"Unknown secrets provider {provider!r}; expected sops, env or infisical."
    )


def infisical_provider(project: Project) -> InfisicalProvider:
    """The infisical provider with the settings under secrets: in stack.yml."""
    # StackConfig keeps the provider's name alone; load_project has checked
    # these settings against the schema already.
    stack = parse_yaml(STACK_FILE, (project.root / STACK_FILE).read_text(newline=""))
    settings = stack["secrets"]
    return InfisicalProvider(
        settings["project_id"], settings["environment"], settings["domain"]
    )
