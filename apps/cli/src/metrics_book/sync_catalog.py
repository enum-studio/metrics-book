"""The export mappings and classification the api decides syncs on.

The api image carries this as `catalog/syncs.json`, root-owned. It is made in
the image build from the manifest `dbt parse` wrote for the deployed commit,
never from a host `target/` or a manifest a job saved, with the reader `mb check`
uses: every column's semantic field in every dataset, and whether dbt `meta`
(`pii`, `sensitivity`) or the dataset's restricted domain restricts it, and the
policy tags each column carries with each tag's mask, which the api turns into
the grant's per-column masks. A missing or
inconsistent mapping or classification raises, so the image is not built. It
carries the definition digest of the files it was made from, which the api
requires to equal the reviewed deployment's.
"""

import argparse
import hashlib
import json
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.checks.syncs import field_resolver
from metrics_book.dbt_packages import validate_lock
from metrics_book.definition_digest import definition_digest
from metrics_book.project import load_project
from metrics_book.project.codeowners import CODEOWNERS_PATHS
from metrics_book.project.policy_tags import PolicyTag, load_policy_tags


def _published(policy: PolicyTag | None) -> dict[str, object]:
    if policy is None:
        return {"mask": "deny", "round_step": None}
    return {
        "mask": policy.mask,
        "round_step": policy.round_step if policy.mask == "round" else None,
    }


def sync_catalog(root: Path, git_sha: str) -> dict[str, object]:
    project = load_project(root)
    if project.syncs or (root / "transform/dbt_project.yml").is_file():
        validate_lock(root)
    resolve = field_resolver(project)
    policies = load_policy_tags(root)
    syncs: list[dict[str, object]] = []
    for sync in project.syncs:
        limits = sync.limits
        fields = resolve(sync)
        carried = sorted({tag for field in fields for tag in field.policy_tags})
        syncs.append(
            {
                "name": sync.name,
                "principal": sync.principal,
                "owner": sync.owner,
                "destination": sync.destination.adapter,
                "purpose": sync.purpose,
                "labels": list(sync.labels),
                "mappings": [
                    {"source": source, "target": target}
                    for source, target in sync.columns.items()
                ],
                "model": sync.model,
                "trigger": sync.trigger,
                "origin": sync.destination.origin,
                "columns": list(sync.columns),
                "primary_key": list(sync.primary_key),
                "fields": [
                    {
                        "dataset": field.dataset,
                        "column": field.column,
                        "field": field.field,
                        "restricted": field.restricted,
                        "policy_tags": list(field.policy_tags),
                        "unfit": list(field.unfit),
                    }
                    for field in fields
                ],
                "unmask": list(sync.unmask),
                # Each carried tag's mask, from git: never from catalog_node,
                # which the jobs lane writes. An undeclared tag reads as deny.
                "policy_tags": {tag: _published(policies.get(tag)) for tag in carried},
                "lease_seconds": limits.read_lease_seconds,
                # The grant's vocabulary (sync_limits_valid in the api's migrations).
                "limits": {
                    "max_rows": limits.max_rows,
                    "max_bytes": limits.max_bytes,
                    "max_requests": limits.max_requests,
                    "max_attempts_24h": limits.attempts_per_day,
                    "min_interval_seconds": limits.min_interval_seconds,
                    "max_bytes_24h": limits.bytes_per_day,
                    "timeout_seconds": limits.timeout_seconds,
                },
            }
        )
    return {
        "git_sha": git_sha,
        "definition_digest": definition_digest(root),
        "syncs": syncs,
    }


def main(argv: Sequence[str] | None = None) -> int:
    """`python -m metrics_book.sync_catalog <project> <git sha>` prints the file."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("git_sha")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--expect-digest")
    args = parser.parse_args(argv)
    catalog = sync_catalog(args.root, args.git_sha)
    if args.expect_digest and catalog["definition_digest"] != args.expect_digest:
        raise ValueError("sync.definition_changed: built definitions differ")
    rendered = json.dumps(catalog, separators=(",", ":"))
    if args.output is None:
        print(rendered)
    else:
        project = load_project(args.root)
        (args.output / "syncs.json").write_text(rendered)
        if not project.syncs:
            # Action/notification images share the sender without enabling the
            # reverse-ETL review contract or requiring sync ownership metadata.
            return 0
        ownership = next(
            args.root / path
            for path in CODEOWNERS_PATHS
            if (args.root / path).is_file()
        )
        deployment = {
            "ownership_digest": hashlib.sha256(ownership.read_bytes()).hexdigest(),
            "sync_owners": sorted({sync.owner for sync in project.syncs}),
        }
        (args.output / "sync-deployment.json").write_text(json.dumps(deployment))
    return 0


if __name__ == "__main__":
    sys.exit(main())
