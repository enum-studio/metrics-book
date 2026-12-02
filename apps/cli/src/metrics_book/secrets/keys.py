"""Entrypoint age keys and host-encrypted native monitor files."""

import re
import shutil
import subprocess
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import Project
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.manifest import (
    ENTRYPOINT_CONTAINERS,
    PROVIDER_CONTAINERS,
    SECRETS_DIR,
    SOPS_CONFIG,
    read_yaml,
)

OPERATOR = "operator"
VM_KEYS_DIR = "/etc/metrics-book/age"
# Where a container's own key is mounted, read-only; stack/secrets/with_secrets.sh
# points sops at it.
CONTAINER_KEY_PATH = "/run/secrets/age.key"


@dataclass(frozen=True, repr=False)
class BackupIdentity:
    identity: str
    recipient: str


def generate_backup_identity() -> BackupIdentity:
    try:
        generated = subprocess.run(
            ["age-keygen"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            timeout=30,
        ).stdout
    except FileNotFoundError:
        raise age_keygen_missing() from None
    except subprocess.CalledProcessError as error:
        diagnostic = error.stderr.decode().strip() if error.stderr else ""
        raise SecretsError(
            "age-keygen failed: "
            f"{diagnostic or 'check the age installation and retry.'}"
        ) from None
    except subprocess.TimeoutExpired:
        raise SecretsError(
            "age-keygen failed; check the age installation and retry."
        ) from None
    try:
        recipient = (
            subprocess.run(
                ["age-keygen", "-y"],
                input=generated,
                capture_output=True,
                check=True,
                timeout=30,
            )
            .stdout.decode()
            .strip()
        )
    except FileNotFoundError:
        raise age_keygen_missing() from None
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        # Child diagnostics can contain key material, so never forward them.
        raise SecretsError(
            "age-keygen failed; check the age installation and retry."
        ) from None
    if not recipient.startswith("age1"):
        raise SecretsError(
            "age-keygen returned no backup recipient; check the age installation."
        )
    identity = next(
        (
            line
            for line in generated.decode().splitlines()
            if line.startswith("AGE-SECRET-KEY-")
        ),
        None,
    )
    if identity is None:
        raise SecretsError(
            "age-keygen returned no backup identity; check the age installation."
        )
    return BackupIdentity(identity, recipient)


def age_keygen_missing() -> SecretsError:
    """Shares the safe missing-tool diagnostic across age-keygen callers."""
    return SecretsError("age-keygen is required: install age, then retry.")


@dataclass(frozen=True)
class AgeKey:
    owner: str
    """A container, or the operator, whose key decrypts every container's file."""
    file: Path
    public_key: str

    @property
    def vm_path(self) -> str | None:
        if self.owner == OPERATOR:
            return None
        return f"{VM_KEYS_DIR}/{self.owner}.key"

    @property
    def compose_variable(self) -> str | None:
        """The host variable compose mounts this key from (stack/compose.yml)."""
        if self.owner == OPERATOR:
            return None
        return f"{self.owner.upper()}_AGE_KEY_FILE"


def default_keys_dir(project_name: str) -> Path:
    """Named for the project in stack.yml, so every checkout of it shares the keys."""
    return Path.home() / ".config" / "metrics-book" / "age" / project_name


@dataclass(frozen=True)
class Initialized:
    """The keys and each container's encrypted file, and what this run wrote."""

    keys: tuple[AgeKey, ...]
    files: tuple[Path, ...]
    created: tuple[Path, ...]
    updated: tuple[Path, ...]
    """secrets/.sops.yaml, when it gained the rule of a container it lacked."""
    kept: tuple[Path, ...]


def init_keys(project: Project, keys_dir: Path) -> Initialized:
    """Makes missing entrypoint keys, sops rules and encrypted container files.

    Native folders use the operator's public key alone. Their provider wrapper
    runs on the trusted host and no provider key enters a native container.

    Keys go into keys_dir, mode 0400. A container's file holds no value yet, and
    anfra's on a duckdb warehouse never will, so a file with_secrets.sh finds
    missing is a broken deploy. What exists is left as it was, so a project made
    before a container was added gains only its missing file and entrypoint key.
    Refuses a keys_dir git could commit, and a missing key that a rule or a file
    already uses: a replaced key leaves every file encrypted to it unreadable. A
    run that fails removes what it created, none of which holds a value yet.
    """
    refuse_a_committable(project, keys_dir)
    if shutil.which("sops") is None:
        raise SecretsError("sops is not installed; it encrypts each container's file.")
    config = project.root / SECRETS_DIR / SOPS_CONFIG
    rules = read_rules(config)
    files = encrypted_files(project)
    paths = {
        owner: keys_dir / f"{owner}.key" for owner in (*ENTRYPOINT_CONTAINERS, OPERATOR)
    }
    found = {
        owner: AgeKey(owner, path, age_keygen(["-y", str(path)]).strip())
        for owner, path in paths.items()
        if path.exists()
    }
    refuse_a_replaced_key(config, rules, files, paths, found)
    before = config.read_text() if config.exists() else None
    folders = [folder for folder in (keys_dir, config.parent) if not folder.exists()]
    created: list[Path] = []
    updated: tuple[Path, ...] = ()
    try:
        keys_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        keys_dir.chmod(0o700)
        for owner, path in paths.items():
            if owner not in found:
                created.append(path)
                found[owner] = generate(owner, path)
        keys = tuple(found[owner] for owner in paths)
        named = rule_owners(rules)
        missing = [
            container_rule(owner, found)
            for owner in PROVIDER_CONTAINERS
            if owner not in named
        ]
        if missing:
            config.parent.mkdir(exist_ok=True)
            if before is None:
                created.append(config)
            else:
                updated = (config,)
            config.write_text(sops_config([*rules, *missing]))
        for path in files:
            if not path.exists():
                created.append(path)
                encrypt_empty(config, path)
    except BaseException as error:
        for path in reversed(created):
            path.unlink(missing_ok=True)
        if updated and before is not None:
            config.write_text(before)
        for folder in folders:
            folder.rmdir()
        if not isinstance(error, SecretsError):
            raise
        raise SecretsError(
            f"{error}\nmb secrets init removed the keys and files this run created; "
            "run it again once that is fixed."
        ) from None
    written = {*created, *updated}
    return Initialized(
        keys=keys,
        files=files,
        created=tuple(created),
        updated=updated,
        kept=tuple(p for p in (*paths.values(), config, *files) if p not in written),
    )


def refuse_a_replaced_key(
    config: Path,
    rules: Sequence[Mapping[str, object]],
    files: Sequence[Path],
    paths: Mapping[str, Path],
    found: Mapping[str, AgeKey],
) -> None:
    """Refuses a missing key that a rule or a file uses, and a rule naming other keys.

    Making a new key for either would leave the files encrypted to the old one
    unreadable.
    """
    named = rule_owners(rules)
    for owner, path in paths.items():
        if owner in found:
            continue
        users = [str(config)] if owner in named or (owner == OPERATOR and rules) else []
        users += [
            str(file)
            for container, file in zip(PROVIDER_CONTAINERS, files, strict=True)
            if file.exists() and owner in (container, OPERATOR)
        ]
        if users:
            raise SecretsError(
                f"{path} is missing, but {', '.join(users)} already use it. mb secrets "
                "init never replaces a key, since files encrypted to the old one would "
                f"become unreadable: put it back in {path.parent}."
            )
    for owner, recipients in named.items():
        if recipients != container_rule(owner, found)["age"]:
            raise SecretsError(
                f"{config} encrypts {owner}'s file to keys other than those in "
                f"{paths[OPERATOR].parent}; these keys belong to another project."
            )


def read_rules(config: Path) -> list[dict[str, object]]:
    if not config.exists():
        return []
    document = read_yaml(config)
    if not isinstance(document, dict) or not isinstance(
        document.get("creation_rules"), list
    ):
        raise SecretsError(f"{config} has no creation_rules list for sops.")
    rules: list[dict[str, object]] = document["creation_rules"]
    generated = {path_regex(owner) for owner in PROVIDER_CONTAINERS}
    patterns = [
        entry["path_regex"]
        for entry in rules
        if isinstance(entry, dict)
        and set(entry) == {"path_regex", "age"}
        and isinstance(entry["age"], str)
        and isinstance(entry["path_regex"], str)
        and entry["path_regex"] in generated
    ]
    if (
        set(document) != {"creation_rules"}
        or len(patterns) != len(rules)
        or len(set(patterns)) != len(patterns)
    ):
        raise refuse(
            codes.SECRETS_REFUSED,
            "Creation rules need unique generated container paths and age only.",
            field="secrets/.sops.yaml",
            suggestion="Restore creation rules from a reviewed mb secrets init commit.",
        )
    return rules


def path_regex(owner: str) -> str:
    return rf"(^|/){re.escape(owner)}\.enc\.yaml$"


def rule_owners(rules: Sequence[Mapping[str, object]]) -> dict[str, object]:
    """The recipients of each container that has a rule, by container."""
    return {
        owner: rule["age"]
        for rule in rules
        for owner in PROVIDER_CONTAINERS
        if rule.get("path_regex") == path_regex(owner)
    }


def rule(key: AgeKey, operator: AgeKey) -> dict[str, object]:
    return {
        "path_regex": path_regex(key.owner),
        "age": f"{key.public_key},{operator.public_key}",
    }


def container_rule(owner: str, keys: Mapping[str, AgeKey]) -> dict[str, object]:
    if owner in ENTRYPOINT_CONTAINERS:
        return rule(keys[owner], keys[OPERATOR])
    return {"path_regex": path_regex(owner), "age": keys[OPERATOR].public_key}


def encrypted_files(project: Project) -> tuple[Path, ...]:
    return tuple(
        project.root / SECRETS_DIR / f"{container}.enc.yaml"
        for container in PROVIDER_CONTAINERS
    )


def encrypt_empty(config: Path, path: Path) -> None:
    """Writes path as an empty mapping, encrypted to the keys config gives it."""
    completed = subprocess.run(
        [
            *("sops", "--config", str(config), "encrypt"),
            *("--filename-override", str(path)),
            *("--input-type", "yaml", "--output-type", "yaml"),
            *("--output", str(path)),
        ],
        input="{}\n",
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise SecretsError(f"sops could not encrypt {path}: {completed.stderr.strip()}")


def refuse_a_committable(project: Project, keys_dir: Path) -> None:
    """Refuses a keys dir inside the project or any git work tree.

    A private key there is one git add away from a commit. A worktree or a
    submodule has a .git file where a clone has a directory; both count.
    """
    resolved = keys_dir.resolve()
    if resolved.is_relative_to(project.root.resolve()):
        where = "inside the project"
    else:
        work_tree = next(
            (
                directory
                for directory in (resolved, *resolved.parents)
                if (directory / ".git").exists()
            ),
            None,
        )
        if work_tree is None:
            return
        where = f"inside the git work tree {work_tree}"
    raise SecretsError(
        f"{keys_dir} is {where}, where a private key can be committed. Keys "
        "belong outside every repository, as in the default "
        f"~/.config/metrics-book/age/{project.stack.name}."
    )


def generate(owner: str, path: Path) -> AgeKey:
    age_keygen(["-o", str(path)])
    path.chmod(0o400)
    return AgeKey(owner, path, age_keygen(["-y", str(path)]).strip())


def age_keygen(arguments: Sequence[str], *, input_value: str | None = None) -> str:
    """Runs age-keygen and returns its stdout, which is only ever a public key."""
    try:
        completed = subprocess.run(
            ["age-keygen", *arguments],
            capture_output=True,
            text=True,
            check=False,
            input=input_value,
            stdin=subprocess.DEVNULL if input_value is None else None,
        )
    except FileNotFoundError:
        raise age_keygen_missing() from None
    if completed.returncode != 0:
        if arguments and arguments[0] == "-y":
            raise SecretsError(
                "age-keygen failed; check the age installation and retry."
            )
        raise SecretsError(f"age-keygen failed: {completed.stderr.strip()}")
    return completed.stdout


def sops_config(rules: Sequence[Mapping[str, object]]) -> str:
    return (
        "# Written by mb secrets init. Each container's file is encrypted to that\n"
        "# container's key and the operator's, so a container reads only its own.\n"
        + yaml.safe_dump({"creation_rules": rules}, sort_keys=False)
    )
