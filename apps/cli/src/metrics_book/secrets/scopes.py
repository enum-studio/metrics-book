"""Names-only checks shared by project checks and secrets check."""

from metrics_book.project import Project
from metrics_book.secrets import (
    CONTAINERS,
    SecretsManifest,
    SecretsProvider,
    load_manifest,
    provider_for,
)
from metrics_book.secrets.manifest import NATIVE_MONITORS, PROVIDER_CONTAINERS
from metrics_book.secrets.providers import InfisicalProvider


def folder_containers(provider: SecretsProvider) -> tuple[str, ...]:
    # Postgres has no remote provider folder. SOPS still checks for an unexpected
    # local file, which can exist without any provisioning or network request.
    return (
        PROVIDER_CONTAINERS if isinstance(provider, InfisicalProvider) else CONTAINERS
    )


def project_folder_findings(project: Project) -> list[dict[str, str]]:
    manifest = load_manifest(project.root).applying_to(project.stack)
    if project.stack.secrets_provider != "sops":
        return []
    provider = provider_for(project)
    return unknown_names(manifest, provider) + misplaced_names(manifest, provider)


def unknown_names(
    manifest: SecretsManifest, provider: SecretsProvider
) -> list[dict[str, str]]:
    """Each name a container holds a value for that the manifest does not give it."""
    return [
        {"container": container, "name": name}
        for container in folder_containers(provider)
        for name in sorted(
            provider.names(container) - set(manifest.environment_names(container))
        )
    ]


def misplaced_names(
    manifest: SecretsManifest, provider: SecretsProvider
) -> list[dict[str, str]]:
    """Each name the host holds that a container's folder holds a value for too."""
    return [
        {"container": container, "name": secret.name}
        for secret in manifest.secrets
        if secret.held_by
        for container in secret.used_by
        if container in folder_containers(provider)
        if secret.name in provider.names(container)
    ]


def mismatched_native_values(
    manifest: SecretsManifest, provider: SecretsProvider
) -> list[dict[str, object]]:
    """Shared native credentials must agree before nested scopes overwrite them."""
    mismatched: list[dict[str, object]] = []
    for secret in manifest.secrets:
        holders = [
            c
            for c in NATIVE_MONITORS
            if c in secret.used_by and secret.name in provider.names(c)
        ]
        if (
            len(holders) > 1
            and len({provider.digest(c, secret.name) for c in holders}) > 1
        ):
            mismatched.append({"name": secret.name, "containers": holders})
    return mismatched
