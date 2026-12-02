"""Keyless validation of the names baked into encrypted project files."""

from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import Project
from metrics_book.project.codeowners import parse_ownership
from metrics_book.secrets import SecretsError, load_manifest, provider_for
from metrics_book.secrets.manifest import CONTAINERS, ManifestNameError

PLACEHOLDER_OWNERS = frozenset({"@your-github-handle", "@your-org/data-team"})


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
                f"Ask a person to run mb secrets remove {name} --container "
                f"{container}, then rebuild.",
            )
            for container in CONTAINERS
            for name in sorted(
                provider.names(container) - set(manifest.environment_names(container))
            )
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
            suggestion="Restore .github/CODEOWNERS with /secrets/, /secrets.yml "
            "and /.github/CODEOWNERS owned by your operator.",
        ) from error
    ownership = parse_ownership(content, ".github/CODEOWNERS")
    if any(PLACEHOLDER_OWNERS.intersection(rule.owners) for rule in ownership.rules):
        raise refuse(
            codes.SECRETS_REFUSED,
            "The project has no configured review owner.",
            field=".github/CODEOWNERS",
            suggestion="Replace placeholder owners with your operator's real GitHub "
            "handle or team, as in mb init --code-owner <your-github-handle>, "
            "and require code owner review on main.",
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
                    f"Add '{rule} {operator}' as the last line of "
                    ".github/CODEOWNERS. Use your operator's real GitHub handle or "
                    "team, as in mb init --code-owner <your-github-handle>, "
                    "and require code owner review on main.",
                )
            )
    if refusals:
        raise RefusalError(refusals)
