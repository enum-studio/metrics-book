"""Keyless validation of the names baked into encrypted project files."""

from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import Project
from metrics_book.project.codeowners import (
    codeowners_files,
    move_first,
    parse_ownership,
)
from metrics_book.secrets import SecretsError, load_manifest, provider_for
from metrics_book.secrets.manifest import (
    CONTAINERS,
    SIGN_IN_CLIENTS,
    ManifestNameError,
)

PLACEHOLDER_OWNERS = frozenset({"@your-github-handle", "@your-org/data-team"})


def inactive_suggestion(name: str, container: str) -> str:
    removal = f"mb secrets remove {name} --container {container}"
    option = next(
        (each for each, names in SIGN_IN_CLIENTS.items() if name in names), None
    )
    if option is None:
        return f"Ask a person to run {removal}, then rebuild."
    return (
        f"Add {option} to sign_in.providers in stack.yml to show it on the "
        f"sign-in page, or ask a person to run {removal}."
    )


def check_stored_names(project: Project) -> None:
    if project.stack.secrets_provider != "sops":
        return
    try:
        manifest = load_manifest(project.root).applying_to(project.stack)
        provider = provider_for(project)
        refusals = [
            Refusal(
                codes.SECRETS_CHECK,
                f"secrets/{container}.enc.yaml.{name}",
                name,
                "stored names must be active for this container's environment",
                inactive_suggestion(name, container),
            )
            for container in CONTAINERS
            for name in sorted(
                provider.names(container) - set(manifest.environment_names(container))
            )
        ]
        # A declared sign-in option without its client stops the api at start.
        stored = provider.names("api")
        refusals += [
            Refusal(
                codes.SECRETS_CHECK,
                f"stack.yml:sign_in.providers[{index}]",
                name,
                "a declared sign-in provider needs its client id and secret "
                "stored for the api",
                f"Ask a person to run mb secrets set {name} --container api, "
                f"or take {option} out of sign_in.providers.",
            )
            for index, option in enumerate(project.stack.sign_in_providers or ())
            for name in SIGN_IN_CLIENTS.get(option, ())
            if name not in stored
        ]
    except ManifestNameError as error:
        raise RefusalError([error.refusal], str(error)) from None
    except SecretsError as error:
        raise refuse(
            codes.SECRETS_REFUSED,
            str(error),
            field="secrets",
            suggestion="Restore valid sops files and run mb secrets check again.",
        ) from None
    if refusals:
        raise RefusalError(
            refusals, "; ".join(f"{r.field}: {r.rule}" for r in refusals)
        )


def check_review_owner(root: Path) -> None:
    path = root / ".github/CODEOWNERS"
    try:
        if path.is_symlink() or path.parent.is_symlink():
            raise OSError("CODEOWNERS must be a regular file")
        content = path.read_bytes() if path.is_file() else b""
    except OSError as error:
        raise refuse(
            codes.SECRETS_REFUSED,
            "The project's .github/CODEOWNERS must be a readable regular file "
            "with supported ownership rules.",
            field=".github/CODEOWNERS",
            suggestion=f"{move_first(root)}Restore .github/CODEOWNERS with "
            "/secrets/, /secrets.yml and /.github/CODEOWNERS owned by your operator.",
        ) from error
    ownership = parse_ownership(content, ".github/CODEOWNERS")
    # Where an earlier upgrade started this file beside the project's own, the check
    # stops here, before the warning that names the other one.
    others = " and ".join(codeowners_files(root)[1:])
    unread = (
        f" GitHub reads no owner named in {others}: move the lines that still count "
        "into .github/CODEOWNERS, above its own lines since the last match wins, and "
        "remove it."
        if others
        else ""
    )
    if any(PLACEHOLDER_OWNERS.intersection(rule.owners) for rule in ownership.rules):
        raise refuse(
            codes.SECRETS_REFUSED,
            "The project has no configured review owner.",
            field=".github/CODEOWNERS",
            suggestion="Replace placeholder owners with your operator's real GitHub "
            "handle or team, as in mb init --code-owner <your-github-handle>, "
            f"and require code owner review on main.{unread}",
        )
    owners = frozenset(owner for rule in ownership.rules for owner in rule.owners)
    operator = next(iter(sorted(owners)), "<your-github-handle>")
    refusals = []
    for rule in ("/secrets/", "/secrets.yml", "/.github/CODEOWNERS"):
        try:
            ownership.require_data_owners(owners, (rule.removeprefix("/"),))
        except RefusalError:
            refusals.append(
                Refusal(
                    codes.SECRETS_REFUSED,
                    ".github/CODEOWNERS",
                    rule,
                    f"The project must own {rule}, including later overrides.",
                    f"{move_first(root)}Add '{rule} {operator}' as the last line of "
                    ".github/CODEOWNERS. Use your operator's real GitHub handle or "
                    "team, as in mb init --code-owner <your-github-handle>, "
                    f"and require code owner review on main.{unread}",
                )
            )
    if refusals:
        raise RefusalError(refusals)
