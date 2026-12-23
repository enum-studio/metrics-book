"""Secrets reach a process as environment variables at start, with one exception.

anfra's reader credential is the one exception: anfra reads it only from a
file, so its own entrypoint renders it from the environment onto a tmpfs only
anfra mounts.

secrets.yml names them; a provider holds the values. Nothing here returns,
prints or logs a value.
"""

from importlib import import_module
from typing import TYPE_CHECKING

# Eager, and light: importing the submodule binds the package's `redact` to the
# module, which this import then rebinds to the function.
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.redact import redact, redactor, written_redactor

if TYPE_CHECKING:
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

# Loaded on first use: a remote read imports secrets.redact alone, and the
# manifest and providers would add YAML and the project format to its start-up.
_HOME = {
    "CONTAINERS": "manifest",
    "SecretsManifest": "manifest",
    "SecretSpec": "manifest",
    "load_manifest": "manifest",
    "EnvProvider": "providers",
    "InfisicalProvider": "providers",
    "SecretsProvider": "providers",
    "SopsProvider": "providers",
    "infisical_provider": "providers",
    "provider_for": "providers",
}


def __getattr__(name: str) -> object:
    module = _HOME.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(import_module(f"{__name__}.{module}"), name)
    globals()[name] = value
    return value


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
    "redactor",
    "written_redactor",
]
