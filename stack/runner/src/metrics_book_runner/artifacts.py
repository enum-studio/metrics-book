"""Private, durable dbt evidence. Postgres decides which run is authoritative."""

import hashlib
import json
import logging
import os
import re
import stat
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, suppress
from pathlib import Path, PurePosixPath
from typing import Any, NoReturn
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from psycopg.types.json import Jsonb

from metrics_book_runner.context import JobContext
from metrics_book_runner.records import STOPPED_MID_RUN
from metrics_book_runner.warehouses import RUN_ID

MAX_BYTES = 32 * 1024 * 1024
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class ArtifactError(Exception):
    pass


class ArtifactTargetMismatchError(ArtifactError):
    pass


@contextmanager
def directory(
    path: Path, *, create: bool = False, path_only: bool = False
) -> Iterator[int]:
    if not path.is_absolute() or ".." in path.parts:
        raise ArtifactError("artifact directory must be absolute without traversal")
    flags = DIRECTORY_FLAGS | (getattr(os, "O_PATH", 0) if path_only else 0)
    descriptor = os.open("/", flags)
    try:
        for part in path.parts[1:]:
            created = False
            if create:
                with suppress(FileExistsError):
                    os.mkdir(part, mode=0o700, dir_fd=descriptor)
                    created = True
            child = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            if created:
                # Private evidence must not inherit the shared store's setgid bit.
                os.fchmod(child, stat.S_IRWXU)
        yield descriptor
    except OSError as error:
        raise ArtifactError("artifact directory is missing or unsafe") from error
    finally:
        os.close(descriptor)


def raised_by_caller(error: BaseException, caller: BaseException | None) -> bool:
    """Whether error is what a caller raised inside a with, or directory()'s
    ArtifactError for it: directory() turns an OSError raised in its block into
    one, with the caller's error as its cause."""
    return caller is not None and (error is caller or error.__cause__ is caller)


def reraise(error: BaseException) -> NoReturn:
    """Raise a caller's error again as the caller raised it, its own context kept
    rather than the handler's."""
    context, suppressed = error.__context__, error.__suppress_context__
    try:
        raise error
    finally:
        error.__context__, error.__suppress_context__ = context, suppressed


@contextmanager
def root_directory(context: JobContext, *, create: bool = False) -> Iterator[int]:
    uri = urlsplit(context.build_artifacts_uri)
    path = Path(unquote(uri.path))
    if uri.scheme != "file" or uri.netloc or uri.query or uri.fragment:
        raise ArtifactError("BUILD_ARTIFACTS_URI must be a local file URI")
    # What the caller raises inside its with passes through as the caller
    # raised it, never as the root's own error.
    caller: BaseException | None = None
    try:
        with directory(path, create=create) as descriptor:
            info = os.fstat(descriptor)
            if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise ArtifactError("artifact root must be runner-owned with mode 0700")
            try:
                yield descriptor
            except BaseException as error:
                caller = error
                raise
    except ArtifactError as error:
        if caller is not None and raised_by_caller(error, caller):
            reraise(caller)
        raise


def read_bytes(descriptor: int, name: str, *, private: bool = False) -> bytes:
    try:
        file = os.open(
            name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor
        )
        with os.fdopen(file, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
                raise ArtifactError("artifact must be a regular file bounded to 32 MiB")
            if private and (
                info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600
            ):
                raise ArtifactError("artifact must be runner-owned with mode 0600")
            data = stream.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise ArtifactError("artifact exceeds 32 MiB")
    except OSError as error:
        raise ArtifactError("artifact is missing, unsafe or invalid JSON") from error
    return data


def read_file(path: Path) -> bytes:
    with directory(path.parent.absolute()) as descriptor:
        return read_bytes(descriptor, path.name)


def fields(
    value: object, required: Mapping[str, type | tuple[type, ...]]
) -> dict[str, Any]:
    if not isinstance(value, dict) or any(
        key not in value
        or type(value[key]) not in (kind if isinstance(kind, tuple) else (kind,))
        for key, kind in required.items()
    ):
        raise ArtifactError("artifact has an invalid field shape")
    return value


def read_json(path: Path) -> dict[str, Any]:
    return parse_json(read_file(path))


def parse_json(data: bytes) -> dict[str, Any]:
    try:
        return fields(json.loads(data), {})
    except (ValueError, RecursionError) as error:
        raise ArtifactError("artifact is invalid JSON") from error


def read_text(path: Path) -> str:
    return read_file(path).decode("utf-8")


def read_document(
    descriptor: int, name: str, *, private: bool = False, digest: str | None = None
) -> dict[str, object]:
    data = read_bytes(descriptor, name, private=private)
    if digest is not None and hashlib.sha256(data).hexdigest() != digest:
        raise ArtifactError("artifact digest disagrees with recorded build")
    try:
        document: object = json.loads(data)
    except ValueError as error:
        raise ArtifactError("artifact is missing, unsafe or invalid JSON") from error
    if not isinstance(document, dict):
        raise ArtifactError("artifact must be a JSON object")
    return document


def model_path(value: object) -> str:
    if not isinstance(value, str) or not value or "\\" in value or "\x00" in value:
        raise ArtifactError("model original_file_path is unsafe")
    value = value.removeprefix("./")
    path = PurePosixPath(value)
    if (
        path.is_absolute()
        or any(part in {"", ".", ".."} for part in value.split("/"))
        or ":" in value
    ):
        raise ArtifactError("model original_file_path contains traversal")
    return f"transform/{value}"


def model_source_path(node: Mapping[str, object], project_name: object) -> str:
    path = model_path(node.get("original_file_path"))
    package = node.get("package_name")
    if not isinstance(package, str) or not re.fullmatch(
        r"[A-Za-z_][A-Za-z0-9_]*", package
    ):
        raise ArtifactError("dbt package_name is unsafe")
    if package == project_name:
        return path
    return f"transform/dbt_packages/{package}/{path.removeprefix('transform/')}"


def validate_manifest(document: Mapping[str, object]) -> None:
    metadata, nodes = document.get("metadata"), document.get("nodes")
    if (
        not isinstance(metadata, dict)
        or not isinstance(nodes, dict)
        or not isinstance(document.get("sources"), dict)
    ):
        raise ArtifactError("manifest is incomplete")
    if not isinstance(metadata.get("invocation_id"), str) or not isinstance(
        metadata.get("project_name"), str
    ):
        raise ArtifactError("manifest metadata is incomplete")
    for unique_id, node in nodes.items():
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", unique_id) or ".." in unique_id:
            raise ArtifactError("manifest unique_id contains traversal")
        if not isinstance(node, dict) or node.get("unique_id") != unique_id:
            raise ArtifactError("manifest node identity is incomplete")
        resource = node.get("resource_type")
        if not isinstance(resource, str) or not unique_id.startswith(f"{resource}."):
            raise ArtifactError("manifest node type disagrees with its identity")
        if node.get("resource_type") in {"model", "seed", "snapshot", "test"}:
            model_source_path(node, metadata["project_name"])


def manifest_entries(manifest: Mapping[str, object]) -> Iterator[Mapping[str, object]]:
    for section in ("nodes", "sources", "disabled"):
        entries = manifest.get(section, {} if section == "disabled" else None)
        if not isinstance(entries, Mapping):
            raise ArtifactError("manifest section is incomplete")
        for value in entries.values():
            for node in value if isinstance(value, (list, tuple)) else [value]:
                if not isinstance(node, Mapping):
                    raise ArtifactError("manifest entry is incomplete")
                yield node


def build_evidence(
    context: JobContext, run_id: str
) -> tuple[int, str, str, str, object, str | None, str]:
    if not RUN_ID.fullmatch(run_id):
        raise ArtifactError("artifact run id contains traversal or is invalid")
    row = context.connection.execute(
        "select s.id, s.status, r.git_sha, r.status, r.finished_at, "
        "s.detail->>'artifact_sha256', r.trigger from run r "
        "join run_step s on s.run_id = r.id "
        "where r.id = %s and s.kind = 'dbt_build' and s.name = 'dbt build' "
        "order by s.id desc limit 1",
        (run_id,),
    ).fetchone()
    if row is None:
        raise ArtifactError("artifact has no recorded build evidence")
    return (
        int(row[0]),
        str(row[1]),
        str(row[2]),
        str(row[3]),
        row[4],
        None if row[5] is None else str(row[5]),
        str(row[6]),
    )


# A run by a core that did not record what each node was built from (baseline.py)
# counts as a baseline when it is the served run, its own
# build is the latest the build store has seen (nothing built since, failed or
# unpublished, left other code in the build file), it built from the same
# transform.PROJECT_FILES (dbt's state comparison does not see a changed var),
# and it
# left nothing stale: a full build, or a state:modified+ build with no exclude
# that itself compared against such a build. By induction every mart it
# carried matches its manifest.
STATE_BASELINE = (
    "select r.id::text from run r join run_step b on b.run_id = r.id "
    "where r.id = %(served)s and r.trigger <> 'bench' "
    "and r.status = 'passed' and r.finished_at is not null "
    "and b.kind = 'dbt_build' and b.name = 'dbt build' and b.status = 'passed' "
    "and b.detail ? 'artifact_sha256' "
    "and b.detail->>'project_digest' = %(digest)s "
    "and coalesce(b.detail->'selection'->>'exclude', '') = '' "
    "and coalesce(b.detail->'selection'->>'select', 'state:modified+') "
    "= 'state:modified+' "
    "and exists (select 1 from run_step p where p.run_id = r.id "
    "and p.kind = 'publish' and p.name = 'publish' and p.status = 'passed') "
    "and b.id = (select max(s.id) from run_step s join run x on x.id = s.run_id "
    "where x.trigger <> 'bench' and s.kind = 'dbt_build' and s.name = 'dbt build' "
    # A later core's build that saved nothing said what it was about to build.
    "and not s.detail ? 'nothing_built' and (s.detail ? 'artifact_sha256' "
    "or not exists (select 1 from run_step k where k.run_id = s.run_id "
    "and k.kind = 'dbt_build' and k.name = 'dbt select'))) "
    # A build step is recorded when dbt exits, so a runner that died mid-build
    # left none: any chain or transform it stopped in since voids the baseline,
    # unless it recorded what it was about to build.
    "and not exists (select 1 from run d where d.trigger <> 'bench' "
    "and d.job in ('chain', 'transform', 'records_refresh') "
    "and d.error = %(stopped)s "
    "and d.started_at >= b.started_at and not exists (select 1 from run_step k "
    "where k.run_id = d.id and k.kind = 'dbt_build' and k.name = 'dbt select'))"
)


# The latest build that saved what it built from. One dbt stopped before its
# first node, such as on a parse error, changed nothing and is passed over.
LATEST_BUILD = (
    "select s.id, r.id::text from run_step s join run r on r.id = s.run_id "
    "where r.trigger <> 'bench' and s.kind = 'dbt_build' and s.name = 'dbt build' "
    "and s.detail ? 'artifact_sha256' and not s.detail ? 'nothing_built' "
    "order by s.id desc limit 1"
)


def state_baseline(context: JobContext, project_digest: str) -> str | None:
    """The served run when it left nothing stale by the rule of a core that
    recorded no baseline, as STATE_BASELINE says; None when it is not such a run."""
    served = context.warehouse.current_run()
    if served is None:
        return None
    row = context.connection.execute(
        STATE_BASELINE,
        {"served": served, "digest": project_digest, "stopped": STOPPED_MID_RUN},
    ).fetchone()
    return None if row is None else str(row[0])


def read_bundle(context: JobContext, run_id: str) -> dict[str, object]:
    """The bundle a run's build saved, passed or failed, checked against its
    recorded digest."""
    step_id, _, _, _, _, digest, _ = build_evidence(context, run_id)
    if digest is None:
        raise ArtifactError("recorded build has no artifact digest")
    with root_directory(context) as root:
        document = read_document(root, f"{run_id}.json", private=True, digest=digest)
    if (document.get("run_id"), document.get("build_step_id")) != (run_id, step_id):
        raise ArtifactError("build evidence disagrees with its recorded run")
    return document


def carried_results(context: JobContext, run_id: str) -> list[dict[str, object]]:
    """Each node's latest result as of run_id's build: its own results, then
    the ones it carried for nodes it did not run. Only ids, statuses and the
    run that ran them, never a message."""
    document = read_bundle(context, run_id)
    results = document.get("run_results")
    own = results.get("results") if isinstance(results, dict) else None
    earlier = document.get("carried_results", [])
    if not isinstance(own, list) or not isinstance(earlier, list):
        raise ArtifactError("run results are incomplete")
    latest: dict[str, dict[str, object]] = {}
    for result, ran_in in [*((r, run_id) for r in own), *((r, None) for r in earlier)]:
        if not isinstance(result, dict):
            raise ArtifactError("run result is incomplete")
        unique_id, outcome = result.get("unique_id"), result.get("status")
        ran = result.get("run_id", ran_in)
        if not isinstance(unique_id, str) or not isinstance(outcome, str):
            raise ArtifactError("run result is incomplete")
        if not isinstance(ran, str) or not RUN_ID.fullmatch(ran):
            raise ArtifactError("carried result names no run")
        latest.setdefault(
            unique_id, {"unique_id": unique_id, "status": outcome, "run_id": ran}
        )
    return list(latest.values())


def statuses(results: Mapping[str, object] | None) -> dict[str, str]:
    """Each node's status in dbt's run results; none when dbt wrote none."""
    if results is None:
        return {}
    listed = fields(results, {"results": list})["results"]
    return {
        result["unique_id"]: result["status"]
        for result in (fields(r, {"unique_id": str, "status": str}) for r in listed)
    }


def without_compiled_code(results: dict[str, object]) -> dict[str, object]:
    """A copy of dbt's run results without each result's compiled_code. No reader
    of a bundle takes it from there, and it grows with the project."""
    listed = results.get("results")
    if not isinstance(listed, list):
        return results
    return {
        **results,
        "results": [
            {key: value for key, value in result.items() if key != "compiled_code"}
            if isinstance(result, dict)
            else result
            for result in listed
        ],
    }


def save_manifest(
    context: JobContext,
    manifest_path: Path,
    *,
    carried_from: str | None = None,
    baseline: Callable[[Mapping[str, Any], Mapping[str, str]], Mapping[str, object]]
    | None = None,
) -> None:
    """Save a valid manifest and its results before transform's tempdir ends.

    A failed build may have no results. Its manifest is diagnosis, and what the
    next state: selector compares with: baseline is given the manifest and each
    node's status, and says which nodes the manifest does not describe.
    Bundles are immutable; the build lock serialises writes and retention.
    A partial build also keeps, for each node it did not run, the latest
    result carried_from's bundle holds, so measures read one bundle.
    """
    context._confirm_locks("save manifest")
    step_id, status, sha, _, _, _, _ = build_evidence(context, context.run_id)
    if sha != context.git_sha:
        raise ArtifactError("artifact SHA disagrees with recorded run")
    with directory(manifest_path.parent) as source:
        manifest = read_document(source, manifest_path.name)
        validate_manifest(manifest)
        results = (
            read_document(source, "run_results.json")
            if os.path.exists(manifest_path.with_name("run_results.json"))
            else None
        )
    document: dict[str, object] = {
        "run_id": context.run_id,
        "git_sha": sha,
        "status": status,
        "build_step_id": step_id,
        "manifest": manifest,
        "run_results": None if results is None else without_compiled_code(results),
    }
    if baseline is not None:
        document["baseline"] = baseline(manifest, statuses(results))
    if carried_from is not None:
        own = results.get("results") if results is not None else None
        ran = {
            result.get("unique_id")
            for result in (own if isinstance(own, list) else [])
            if isinstance(result, dict)
        }
        nodes = manifest["nodes"]
        assert isinstance(nodes, dict)

        def reran(unique_id: object) -> bool:
            # A test that reads a model this build ran describes the old model.
            node = nodes.get(unique_id)
            depends = node.get("depends_on") if isinstance(node, dict) else None
            upstream = depends.get("nodes") if isinstance(depends, dict) else None
            return isinstance(upstream, list) and bool(ran.intersection(upstream))

        document["carried_results"] = [
            result
            for result in carried_results(context, carried_from)
            if result["unique_id"] not in ran
            and not (
                str(result["unique_id"]).startswith("test.")
                and reran(result["unique_id"])
            )
        ]
    data = json.dumps(document, allow_nan=False, separators=(",", ":")).encode()
    size = f"{len(data) / 2**20:.2f} MiB"
    limit = f"{MAX_BYTES / 2**20:.2f} MiB"
    if len(data) > MAX_BYTES:
        raise ArtifactError(
            f"artifact bundle is {size} and the limit is {limit}: "
            "compile fewer or shorter queries"
        )
    # The SQL left out is scanned too: a compiled unit test stands nowhere else.
    scanned = data if results is None else data + json.dumps(results).encode()
    for secret in context.secret_values:
        if secret and (
            secret.encode() in scanned or json.dumps(secret)[1:-1].encode() in scanned
        ):
            raise ArtifactError("artifact bundle contains a secret value")
    if len(data) > MAX_BYTES * 0.8:
        logging.getLogger(__name__).warning(
            "artifact bundle is %s; a build fails at the limit of %s", size, limit
        )
    name = f"{context.run_id}.json"
    with root_directory(context, create=True) as root:
        temporary = f".{uuid4()}.tmp"
        file = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=root,
        )
        try:
            with os.fdopen(file, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            try:
                os.link(temporary, name, src_dir_fd=root, dst_dir_fd=root)
            except FileExistsError as error:
                raise ArtifactError("artifact is immutable per run") from error
            os.fsync(root)
        finally:
            if temporary in os.listdir(root):
                os.unlink(temporary, dir_fd=root)
        # Benchmark artifacts must not replace the proof for a live run id.
        if context.build_artifacts_uri == context.live_build_artifacts_uri:
            context.connection.execute(
                "update run_step set detail = detail || %s where id = %s",
                (
                    Jsonb({"artifact_sha256": hashlib.sha256(data).hexdigest()}),
                    step_id,
                ),
            )
        retain(context, root)
    if status == "passed":
        context.saved_manifest = manifest


def read_manifest(context: JobContext) -> Mapping[str, object]:
    """Read the latest completed successful build, refusing stale SHA evidence."""
    row = context.connection.execute(
        "select r.id::text, r.git_sha from run r where r.status = 'passed' "
        "and r.trigger <> 'bench' and r.finished_at is not null "
        "and exists (select 1 from run_step s "
        "where s.run_id = r.id and s.kind = 'dbt_build') "
        "order by r.finished_at desc, r.id desc limit 1"
    ).fetchone()
    if row is None:
        raise ArtifactError("no successful recorded transform manifest")
    if row[1] != context.git_sha:
        raise ArtifactError("latest successful manifest has a stale SHA")
    return read_run_manifest(context, str(row[0]))


def read_run_manifest(
    context: JobContext,
    run_id: str,
    *,
    current: bool = False,
    failed: bool = False,
    published: bool = False,
    target: str | None = None,
) -> Mapping[str, object]:
    """Read successful evidence, permitting this locked run before it finishes
    with current=True. failed=True reads this locked run's own build though it
    is never served, failed or passed, to say what it left behind.
    published=True also permits a failed chain's successful published/cataloged
    build at this SHA. The manifest supplies blockers, never ownership."""
    step_id, status, sha, run_status, finished, digest, trigger = build_evidence(
        context, run_id
    )
    if trigger == "bench":
        raise ArtifactError("benchmark manifest is not live evidence")
    own_build = current and run_id == context.run_id and sha == context.git_sha
    if own_build:
        context._confirm_locks("read current manifest")
    completed = False
    if (
        published
        and run_status == "failed"
        and finished is not None
        and sha == context.git_sha
    ):
        context._confirm_locks("read published manifest")
        completed = context.connection.execute(
            "select (select status from run_step where run_id = %s "
            "and kind = 'publish' and name = 'publish' "
            "order by id desc limit 1) = 'passed' "
            "and (select status from catalog_sync where run_id = %s "
            "and git_sha = %s and finished_at is not null "
            "order by started_at desc, id desc limit 1) in ('passed', 'skipped')",
            (run_id, run_id, context.git_sha),
        ).fetchone() == (True,)
    if status not in (
        ("failed", "passed") if failed and own_build else ("passed",)
    ) or not (
        (run_status == "passed" and finished is not None)
        or (own_build and run_status == "running" and finished is None)
        or completed
    ):
        raise ArtifactError("manifest requires an exact successful recorded run")
    if digest is None:
        raise ArtifactError("recorded build has no artifact digest")
    with root_directory(context) as root:
        document = read_document(root, f"{run_id}.json", private=True, digest=digest)
    if any(
        document.get(key) != expected
        for key, expected in (
            ("run_id", run_id),
            ("git_sha", sha),
            ("status", status),
            ("build_step_id", step_id),
        )
    ):
        raise ArtifactError("manifest metadata disagrees with recorded evidence")
    manifest, results = document.get("manifest"), document.get("run_results")
    if not isinstance(manifest, dict) or not isinstance(results, dict):
        raise ArtifactError("manifest or run results are incomplete")
    validate_manifest(manifest)
    metadata = results.get("metadata")
    manifest_metadata = manifest["metadata"]
    assert isinstance(manifest_metadata, dict)
    if (
        not isinstance(metadata, dict)
        or metadata.get("invocation_id") != manifest_metadata["invocation_id"]
        or not isinstance(results.get("results"), list)
    ):
        raise ArtifactError("run results do not match manifest invocation")
    if target is not None:
        arguments = results.get("args")
        if not isinstance(arguments, dict) or arguments.get("target") != target:
            raise ArtifactTargetMismatchError(
                "manifest was built for another dbt target"
            )
    return manifest


def retain(context: JobContext, root: int) -> None:
    # Keep published rollback candidates even if a later job failed, and the
    # latest rollback target even after it has fallen outside the last three. A
    # records_refresh takes the place of the run it was built on, as it does in
    # the warehouse (publish's replace_served), so each chain counts once.
    rows = context.connection.execute(
        "select run_id from (select distinct on (chain) run_id, chain from ("
        "select s.id, s.run_id::text as run_id, "
        "count(*) filter (where r.job <> 'records_refresh') over (order by s.id) "
        "as chain from run_step s join run r on r.id = s.run_id "
        "where r.trigger <> 'bench' and s.kind = 'publish' "
        "and s.name = 'publish' and s.status = 'passed') published "
        "order by chain desc, id desc) latest order by chain desc limit 3"
    ).fetchall()
    keep = {str(row[0]) for row in rows} | {context.run_id}
    rollback = context.connection.execute(
        "select detail->>'run_id' from run_step where kind = 'rollback' "
        "and status = 'passed' order by id desc limit 1"
    ).fetchone()
    if rollback:
        keep.add(str(rollback[0]))
    # A state: selector reads the served run's bundle, kept above, and this one.
    latest = context.connection.execute(LATEST_BUILD).fetchone()
    if latest:
        keep.add(str(latest[1]))
    for status in ("passed", "failed"):
        row = context.connection.execute(
            "select r.id::text from run r join run_step s on s.run_id = r.id "
            "where r.trigger <> 'bench' and r.status = %s and s.kind = 'dbt_build' "
            "order by r.finished_at desc, s.id desc limit 1",
            (status,),
        ).fetchone()
        if row:
            keep.add(str(row[0]))
    for name in os.listdir(root):
        if (
            name.startswith(".")
            and name.endswith(".tmp")
            and RUN_ID.fullmatch(name[1:-4])
        ):
            os.unlink(name, dir_fd=root)
            continue
        run_id = name.removesuffix(".json")
        if name.endswith(".json") and RUN_ID.fullmatch(run_id) and run_id not in keep:
            try:
                read_document(root, name, private=True)
            except ArtifactError as error:
                logging.getLogger(__name__).warning(
                    "retained invalid artifact %s: %s", name, error
                )
                continue
            os.unlink(name, dir_fd=root)
    os.fsync(root)
