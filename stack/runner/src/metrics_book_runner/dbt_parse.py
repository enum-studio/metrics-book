"""The last run's dbt parse, kept so the next dbt starts warm.

dbt writes what it parsed to partial_parse.msgpack in its target folder, and a
later dbt in that folder parses only the files that changed. Each run's
workspace is a new folder, so every run parsed the whole project again: about
10 s of each dbt call on the example, three times in a run. The worker keeps
the file a run's select step wrote and writes it into the target folders of
that run's lineage step and of the next run, before dbt starts
(docs/decisions/runner.md, "dbt starts from the last run's parse").

dbt itself decides what of the file it may use: it compares each file's hash,
the profile, the variables and the environment variables the project read, and
parses again whatever changed. What it cannot check is that the file says what
dbt wrote. So the worker reads it before the build starts: the select step
parses and lists nodes, and runs no SQL, while a model's SQL can write any file
of the run's folder, and the lineage step takes the policy tags from what it
parses. A warehouse that has no select step keeps nothing. The file is kept
only for that commit and that project folder, and while the core, dbt, the
adapter and their versions are the ones that wrote it. It lives in the memory of
the worker process, so nothing else writes it between runs, and a new worker
starts cold. A benchmark's runs neither keep nor use it.
"""

import hashlib
import hmac
import os
import secrets
from dataclasses import dataclass
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from metrics_book_runner.artifacts import ArtifactError, read_file
from metrics_book_runner.context import JobContext
from metrics_book_runner.identity import share_directory
from metrics_book_runner.new_locks import check_build

PARSE_FILE = "partial_parse.msgpack"
# The secret values' digest is keyed per process, so a key never seen outside
# this worker cannot be checked against a guess.
_SECRETS_KEY = secrets.token_bytes(32)


@dataclass(frozen=True)
class _Kept:
    key: tuple[str, ...]
    data: bytes


def _key(context: JobContext) -> tuple[str, ...] | None:
    """The commit, the project folder, the core's build, dbt and the adapter
    with their versions, and a digest of the run's secret values: dbt keeps the
    value of each environment variable the project read, so a rotated secret
    starts cold. None for a benchmark, or where a version is unknown: such a
    run neither keeps nor uses a parse."""
    if context.benchmark_environment is not None:
        return None
    adapter = str(context.warehouse.dbt_target()["type"])
    try:
        versions = (version("dbt-core"), version(f"dbt-{adapter}"))
    except PackageNotFoundError:
        return None
    held = hmac.new(_SECRETS_KEY, digestmod=hashlib.sha256)
    for value in sorted(context.secret_values):
        held.update(hashlib.sha256(value.encode()).digest())
    return (
        context.git_sha,
        str(context.project.root.resolve()),
        check_build(),
        adapter,
        *versions,
        held.hexdigest(),
    )


class KeptParse:
    """One run's partial_parse.msgpack, for the runs of the same commit."""

    def __init__(self) -> None:
        self._kept: _Kept | None = None

    def keep(self, context: JobContext, target: Path) -> None:
        """Keeps the file dbt left in target, before any SQL ran. A file the
        worker cannot read safely, or one over the artifact bound, keeps
        nothing: the next run parses the whole project."""
        key = _key(context)
        if key is None:
            return
        try:
            data = read_file(target / PARSE_FILE)
        except ArtifactError:
            self._kept = None
            return
        self._kept = _Kept(key, data)

    def seed(self, context: JobContext, target: Path) -> bool:
        """Writes the kept file into target, the target folder of a dbt that has
        not started, and says whether it did."""
        kept = self._kept
        key = _key(context)
        if kept is None or key is None:
            return False
        if kept.key != key:
            # Another commit, build or set of secrets: never used again.
            self._kept = None
            return False
        try:
            target.mkdir(exist_ok=True)
            share_directory(target)
            # The step's dbt replaces the file when it writes its own.
            descriptor = os.open(
                target / PARSE_FILE,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o660,
            )
        except OSError:
            # A file or link already there: dbt parses the whole project.
            return False
        with os.fdopen(descriptor, "wb") as output:
            # The mode os.open was given is narrowed by the umask.
            os.fchmod(output.fileno(), 0o660)
            output.write(kept.data)
        return True


KEPT_PARSE = KeptParse()
