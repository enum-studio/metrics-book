"""Secrets reach a process as environment variables at start, with one exception.

anfra's reader credential is the one exception: anfra reads it only from a
file, so its own entrypoint renders it from the environment onto a tmpfs only
anfra mounts.

secrets.yml names them; a provider holds the values. Nothing here returns,
prints or logs a value.
"""

from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.manifest import (
    CONTAINERS,
    SecretsManifest,
    SecretSpec,
    load_manifest,
)
from metrics_book.secrets.providers import (
    EnvProvider,
    InfisicalProvider,
    SecretsProvider,
    SopsProvider,
    infisical_provider,
    provider_for,
)
from metrics_book.secrets.redact import redact

__all__ = [
    "CONTAINERS",
    "EnvProvider",
    "InfisicalProvider",
    "SecretSpec",
    "SecretsError",
    "SecretsManifest",
    "SecretsProvider",
    "SopsProvider",
    "infisical_provider",
    "load_manifest",
    "provider_for",
    "redact",
]
