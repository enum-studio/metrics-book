"""The secrets a project's containers hold, by name, with what uses each.

`mb build` bakes this into the api image as `catalog/secrets.json`. It holds names
and what git says about them, never a value. The api takes the names it reports on,
and which of them may show a hint, from here.
"""

import json

from metrics_book.project import Project
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.secrets import load_manifest
from metrics_book.secrets.manifest import DESTINATION_PREFIXES, SecretSpec


def secret_catalog(project: Project) -> list[dict[str, object]]:
    """Each secret that applies: the core's, then the project's, in file order.

    `position` is the secret's place in that order, counted from 1. The commit fixes
    it, so an audit row can name a secret by it.
    """
    pipelines = sorted(
        path.parent.name for path in (project.root / "pipelines").glob("*/__init__.py")
    )

    def area_and_users(secret: SecretSpec) -> tuple[str, list[str]]:
        name = secret.name
        if secret.core:
            return secret.area, list(secret.used_by)
        if name.startswith(DESTINATION_PREFIXES):
            return "warehouse", pipelines
        if name.startswith("SOURCES__"):
            # The one load child that receives it (context.py in the runner).
            return "pipelines", [
                each
                for each in pipelines
                if name.startswith(f"SOURCES__{each.upper()}__")
            ]
        if name.startswith("DESTINATION__"):
            return "syncs", [
                sync.name
                for sync in project.syncs
                if name in sync.destination.secret_names
            ]
        if name.startswith("CONNECTION__"):
            return "connections", [name.split("__")[1].lower()]
        if name.startswith("DBT_ENV_SECRET_"):
            return "dbt", ["dbt models"]
        # The manifest admits no other project name.
        return "notifications", [
            channel
            for channel, declared in NOTIFICATION_SECRET_NAMES.items()
            if declared == name
        ]

    secrets = []
    applying = load_manifest(project.root).applying_to(project.stack).secrets
    for position, secret in enumerate(applying, start=1):
        area, used_by = area_and_users(secret)
        secrets.append(
            {
                "position": position,
                "name": secret.name,
                "description": secret.description,
                "how_to_get": secret.how_to_get,
                "required": secret.required,
                "rotate_days": secret.rotate_days,
                "containers": list(secret.used_by),
                "held_by": secret.held_by,
                "hint_allowed": secret.last4,
                "origin": "core" if secret.core else "project",
                "area": area,
                "used_by": used_by,
            }
        )
    return secrets


def secret_catalog_json(project: Project) -> str:
    return json.dumps({"secrets": secret_catalog(project)}, separators=(",", ":"))
