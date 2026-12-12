"""The restricted domains the api decides datasets and models on.

The api image carries this as `catalog/model_domains.json`, root-owned. The api
build makes it in the project's jobs image, from the manifest `dbt parse` wrote
there for the deployed commit and the project's `access/domains.yml`
(docs/specs/2026-11-29-access-by-domain.md, decision 5). A project without
`dbt_project.yml` gets a map with no nodes.

The same build refuses what `mb check` refuses from the manifest
(`project.domain_exposure`): a dataset that exposes a model built on another
domain's restricted one (`domains.restricted_exposed`), a dataset model that
resolves to no node (`domains.unresolved_model`), a model that reads a restricted
relation by its literal name (`domains.literal_restricted_read`), an undeclared
node domain and a model's `meta` domain. So a dataset never serves a restricted
model's data to another domain's readers, even when `mb check` was skipped.

It refuses the two states that would open a restricted dataset without one:
policies that cannot enforce a restricted domain (`domains.policies_outdated`)
and a retired sensitivity tag (`access.sensitivity_tag_retired`), which older
policies closed on and current ones ignore.
"""

import argparse
import json
import os
import sys
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from metrics_book.dbt_profile import STAND_IN_ENVIRONMENT, stand_in_target
from metrics_book.project import STACK_FILE, parse_stack
from metrics_book.project.domain_exposure import (
    Problem,
    declaration_problems,
    exposure_problems,
    policies_problems,
    retired_tag_problems,
)
from metrics_book.project.domain_uses import aml_blocks
from metrics_book.project.domains import DBT_PROJECT, load_domains
from metrics_book.project.model_domains import model_domains_document
from metrics_book.project.policy_reads import policy_reads_document

FILE = "model_domains.json"
# What the project's policies read beyond the question: the api keeps no answer
# across requests when any policy reads more (project/policy_reads.py).
POLICY_READS_FILE = "policy_reads.json"
MANIFEST = "transform/target/manifest.json"
# dbt compile of a large project on a quiet build host takes well under this.
COMPILE_SECONDS = 600


class ExposedError(Exception):
    """The manifest holds what `mb check` refuses: the build stops."""

    def __init__(self, problems: list[Problem]) -> None:
        self.problems = problems
        super().__init__(
            "\n".join(
                f"{each.code}: {each.field}: {each.rule}; {each.suggestion}"
                for each in problems
            )
        )


class CompileError(Exception):
    """dbt could not compile the project, so what its models read is unknown."""


def _manifest(root: Path) -> Mapping[str, Any]:
    if not (root / DBT_PROJECT).is_file():
        return {}
    loaded = json.loads((root / MANIFEST).read_text())
    if not isinstance(loaded, dict):
        raise ValueError(f"{MANIFEST} is not a JSON object")
    return loaded


def _warehouse(root: Path) -> str:
    stack = root / STACK_FILE
    if not stack.is_file():
        return "duckdb"
    return parse_stack(stack.read_text(), allow_missing_search=True).warehouse.type


def compiled_manifest(root: Path) -> Mapping[str, Any]:
    """dbt's manifest from an offline `dbt compile` of the project's own models,
    on a stand-in profile of its warehouse, so each model carries the SQL it reads.
    It is `mb check`'s own offline compile (`dbt_rules.dialect.offline_compile`),
    with every route to a warehouse closed; the jobs image's own manifest is left
    as it is. Raises CompileError."""
    from metrics_book.dbt_rules.dialect import offline_compile
    from metrics_book.dbt_rules.harness import (
        Harness,
        HarnessError,
        HarnessTimeoutError,
    )

    project = root / "transform"
    profile = {
        "metrics_book": {
            "target": "compile",
            "outputs": {"compile": stand_in_target(_warehouse(root))},
        }
    }
    with tempfile.TemporaryDirectory(prefix="mb-model-domains-") as directory:
        state = Path(directory)
        (state / "profiles.yml").write_text(json.dumps(profile))
        environment = {
            **os.environ,
            "HOME": str(state),
            "DBT_PROFILES_DIR": str(state),
            "DBT_TARGET_PATH": str(state / "target"),
            "DBT_LOG_PATH": str(state / "logs"),
            "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
            **STAND_IN_ENVIRONMENT,
            # The template's macros read a run's id; the nil uuid names no run.
            "MB_RUN_ID": "00000000-0000-0000-0000-000000000000",
        }
        harness = Harness(project, state, environment, COMPILE_SECONDS)
        try:
            offline_compile(harness)
        except HarnessTimeoutError as error:
            # The build has no --timeout-seconds: the bound is COMPILE_SECONDS.
            raise CompileError(
                f"dbt compile did not finish within the build's {COMPILE_SECONDS} "
                "seconds: remove compile-time warehouse queries from the models, "
                "such as run_query or a macro that reads a table"
            ) from error
        except HarnessError as error:
            raise CompileError(f"dbt compile failed: {str(error)[-2000:]}") from error
        loaded = json.loads((state / "target/manifest.json").read_text())
    if not isinstance(loaded, dict):
        raise CompileError("dbt compile wrote a manifest that is not a JSON object")
    return loaded


def model_domains_catalog(root: Path, *, compile: bool = False) -> dict[str, object]:
    """The file's document, or ExposedError naming everything it refuses.

    With `compile`, a project that declares a restricted domain is compiled, so
    a relation its models read that dbt records no edge for travels or is
    refused (`domains.unresolved_relation`), as in `mb check`. The api build
    always compiles; raises CompileError when dbt cannot."""
    domains = load_domains(root)
    flags = {name: each.restricted for name, each in domains.items()}
    restricted = {name for name, closed in flags.items() if closed}
    manifest = (
        compiled_manifest(root)
        if compile and restricted and (root / DBT_PROJECT).is_file()
        else _manifest(root)
    )
    blocks = aml_blocks(root)
    problems = [
        *policies_problems(root, sorted(restricted)),
        *retired_tag_problems(root, blocks, domains),
        *declaration_problems(manifest, domains),
        *exposure_problems(manifest, restricted, blocks, root),
    ]
    if problems:
        raise ExposedError(problems)
    return model_domains_document(manifest, flags)


def main(argv: Sequence[str] | None = None) -> int:
    """`python -m metrics_book.model_domains_catalog <project> --output <dir>`."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--compile",
        action="store_true",
        help="compile the project's models first, as the api build does",
    )
    arguments = parser.parse_args(argv)
    try:
        document = model_domains_catalog(arguments.root, compile=arguments.compile)
    except (ExposedError, CompileError) as error:
        print(error, file=sys.stderr)
        return 1
    (arguments.output / FILE).write_text(json.dumps(document, separators=(",", ":")))
    (arguments.output / POLICY_READS_FILE).write_text(
        policy_reads_document(arguments.root)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
