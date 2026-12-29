"""Compare the pinned anfra with the pin before it on one published warehouse.

A pin change adds its image to ENGINE_PINS and empties `expected_changes` in
anfra_answers.json. An answer the new engine gives differently fails until it is
listed there, which needs the reason in the upgrade's record (AGENTS.md, rule 15).

Regenerate the pin after reviewing the retained sample answers:

    MB_TEST_ROTATION_BASE=HEAD uv run pytest stack/e2e/test_anfra_upgrade.py -q
    PYTHONPATH=. uv run python stack/e2e/anfra_upgrade_support.py

The first command retains answers even when the existing digest is missing or
outdated. The second writes their digests and leaves `expected_changes` alone.
Rerun the tests to verify the pin.
"""

import hashlib
import json
import os
import re
import subprocess
import time
from collections.abc import Iterator, Mapping
from contextlib import ExitStack, contextmanager
from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any
from uuid import uuid4

import yaml
from e2e_support import CORE_ROOT, E2eStack, docker_builds, e2e_name, run

from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import existing_stack
from metrics_book.dev.test_resources import resource_labels
from metrics_book.dev.workspace import locate
from metrics_book.project import load_project
from metrics_book.result_values import calendar_date
from metrics_book.secrets import load_manifest
from metrics_book.semantic_rules.aml import read_repo

# Every anfra the core has pinned since 0.25.0, oldest first. The last is the one
# in stack/compose.yml; the comparison runs it beside the one before it, which is
# the upgrade people make. A much older engine cannot open the marts: 0.14.2, the
# fixed baseline before, reads no DuckDB 1.5 file (docs/decisions/anfra.md).
ENGINE_PINS = (
    "ghcr.io/holistics/anfra:0.25.0@sha256:"
    "bec80c79a4f163551b0028ae7e1a7073cccd36248cb0810a858f3ad37c77f4df",
    "ghcr.io/holistics/anfra:0.25.1@sha256:"
    "772daf2519cc09c56f8538d75271dc823f66a2b0e62a4970ed609fac937d5581",
    "ghcr.io/holistics/anfra:0.26.0@sha256:"
    "cff3e481e5af45c44f47a4e55dd6fd0fdf020667e0968b9ba5f4d049cb5557e5",
    "ghcr.io/holistics/anfra:0.28.0@sha256:"
    "88da7d340cbf904f5b84b11896b07b9abd5536ccd5926e31e29855e63d064160",
    "ghcr.io/holistics/anfra:0.30.0@sha256:"
    "f9bfebe942040bd64d486aae4a28e17705b7035257e3e4c23400115915503c5e",
    "ghcr.io/holistics/anfra:0.31.0-rc.2@sha256:"
    "476381aad647ac08193caeb08aa2b799226ac4517a8f2726b95b5c08b94a9aa8",
)

# The previous engine runs as the current one does, in the same image recipe and
# with the same limits. It takes no credentials and joins only the query network.
PREVIOUS_COMPOSE = """\
services:
  {hostname}:
    extends:
      file: {project_compose}
      service: anfra
    container_name: {hostname}
    deploy:
      replicas: 1
    image: {image}
    labels: {labels}
    environment:
      MB_SECRETS_PROVIDER: env
    networks: !override [query]
    volumes: !override
      - marts:/data/marts:ro
      - anfra_config:/data/anfra_config:ro
      - anfra_scratch:/data/anfra_scratch
"""
ENGINE_OWNER = "org.metrics-book.anfra-upgrade"
VERSION_PROBE = """\
import {readFileSync} from 'node:fs';
const endpoints = JSON.parse(readFileSync(0, 'utf8'));
const versions = {};
for (const [version, endpoint] of Object.entries(endpoints)) {
  const response = await fetch(`http://${endpoint}:7878/api/core.version`, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Version probe ${version}: ${response.status}`);
  const found = (await response.json()).version;
  if (typeof found !== 'string') throw new Error(`Missing version: ${version}`);
  versions[version] = found;
}
console.log(JSON.stringify(versions));
"""

ANSWERS = CORE_ROOT / "stack/e2e/anfra_answers.json"
GROUPED_QUERIES = CORE_ROOT / "stack/e2e/anfra_grouped_queries.json"
# A closed month of the sample data.
GROUPED_PERIOD = "2026-08"


def compared_pins() -> tuple[str, str]:
    """The previous and the current anfra image."""
    compose = yaml.safe_load((CORE_ROOT / "stack/compose.yml").read_text())
    current = compose["x-base-images"]["anfra"]
    previous, last = ENGINE_PINS[-2:]
    assert last == current, (
        f"stack/compose.yml pins {current}: add it last to ENGINE_PINS in "
        "stack/e2e/anfra_upgrade_support.py and empty expected_changes in "
        "stack/e2e/anfra_answers.json"
    )
    return previous, current


def engine_version(image: str) -> str:
    return image.partition("@")[0].rpartition(":")[2]


def answer_digest(answer: dict[str, Any]) -> str:
    answer = deepcopy(answer)
    for value in answer.values():
        if "columns" not in value:
            continue
        columns = value.pop("columns")
        for row in value["records"]:
            for index, column in enumerate(columns):
                if column.get("semantic_type") == "date" and row[index] is not None:
                    row[index] = calendar_date(row[index])
        value["records"].sort(key=json.dumps)
    for key, metrics in answer.items():
        if "|" not in key:
            continue
        # dlt labels vary per load; preserve each member's complete metric vector.
        labels: dict[str, dict[str, Any]] = {}
        if key.endswith(".refund_line_id"):
            for metric, value in metrics.items():
                for label, amount in value.get("records", []):
                    labels.setdefault(label, {})[metric] = amount
        for value in metrics.values():
            for row in value.get("records", []):
                if labels:
                    row[0] = json.dumps(labels[row[0]], sort_keys=True)
                # Parallel floating sums vary in rate labels, never money values.
                elif key.endswith(".expected_return_rate") and row[0] is not None:
                    row[0] = format(Decimal(row[0]), ".15g")
            if "records" in value:
                value["records"].sort(key=json.dumps)
    return hashlib.sha256(
        json.dumps(answer, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def moved_answers(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    """The queries the two engines answer differently, a refusal included."""
    assert before.keys() == after.keys(), "The engines were asked different queries"
    return sorted(
        key
        for key in before
        if answer_digest({key: before[key]}) != answer_digest({key: after[key]})
    )


@contextmanager
def engine_versions(stack: E2eStack) -> Iterator[dict[str, str]]:
    assert stack.warehouse == "duckdb"
    runtime = existing_stack(locate(stack.root, CORE_ROOT), SubprocessExecutor())
    project = load_project(stack.root)
    manifest = load_manifest(stack.root).applying_to(project.stack)
    names = " ".join(
        secret.name for secret in manifest.for_container("anfra") if not secret.held_by
    )
    owner = uuid4().hex
    previous_pin, current_pin = compared_pins()
    previous = e2e_name(stack.group, stack.warehouse, "anfra_previous", owner)
    hostname = "anfra-before-" + previous.removeprefix("mb_e2e_").replace("_", "-")
    endpoints = {"before": hostname, "after": "anfra"}

    def compose(*arguments: str, stdin: str | None = None, timeout: float = 30) -> str:
        return run(
            list(runtime.compose("--file", str(previous_compose), *arguments)),
            cwd=stack.root,
            env=runtime.environment(),
            stdin=stdin,
            timeout=timeout,
        )

    def remove_previous() -> None:
        # Startup can time out after creating the container. Select by the
        # attempt's label, then remove by immutable container ID.
        containers = run(
            [
                "docker",
                "container",
                "ls",
                "--all",
                "--quiet",
                "--no-trunc",
                f"--filter=label={ENGINE_OWNER}={owner}",
            ],
            timeout=30,
        ).splitlines()
        if containers:
            run(["docker", "rm", "--force", "--volumes", *containers], timeout=30)

    with (
        TemporaryDirectory(prefix="mb_anfra_upgrade_") as directory,
        ExitStack() as cleanup,
    ):
        previous_compose = Path(directory) / "compose.yml"
        previous_compose.write_text(
            PREVIOUS_COMPOSE.format(
                hostname=hostname,
                project_compose=json.dumps(str(stack.root / "compose.yml")),
                image=previous,
                labels=json.dumps({**resource_labels(), ENGINE_OWNER: owner}),
            )
        )
        with docker_builds():
            run(
                [
                    "docker",
                    "build",
                    "--quiet",
                    "--file",
                    str(CORE_ROOT / "stack/project/anfra.Dockerfile"),
                    "--target",
                    "compose",
                    "--build-arg",
                    f"BASE_IMAGE={previous_pin}",
                    "--build-arg",
                    f"JOBS_IMAGE={stack.jobs_image}",
                    "--build-arg",
                    f"SECRETS_PROVIDER={project.stack.secrets_provider}",
                    "--build-arg",
                    f"ANFRA_ENV_NAMES={names}",
                    "--tag",
                    previous,
                    str(stack.root),
                ]
            )
            cleanup.callback(run, ["docker", "image", "rm", previous], timeout=30)
        canonical = set(compose("ps", "--quiet", "anfra").splitlines())
        assert canonical, "expected a running current Anfra container"
        cleanup.callback(remove_previous)
        compose("up", "--detach", "--wait", "--no-deps", hostname, timeout=180)
        assert canonical == set(compose("ps", "--quiet", "anfra").splitlines())
        versions = json.loads(
            compose(
                "exec",
                "-T",
                "api",
                "node",
                "--input-type=module",
                "-e",
                VERSION_PROBE,
                stdin=json.dumps(endpoints),
            )
        )
        assert versions == {
            "before": engine_version(previous_pin),
            "after": engine_version(current_pin),
        }, versions
        yield endpoints
        assert canonical == set(compose("ps", "--quiet", "anfra").splitlines())


# The current engine's answers of the last capture, one file a bucket.
PINNED_ANSWERS = CORE_ROOT / ".metrics_book/state/anfra-pinned-answers"
SNAPSHOT_BATCH = 64
# Each grouped field can require repeated bisection of its measure list.
GROUPED_BATCH = 8
SNAPSHOT_BATCH_SECONDS = 180
SNAPSHOT_CLEANUP_RESERVE = 120
SNAPSHOT_RESULT_RESERVE = 5
DISPATCH_SCRIPT = """
async function dispatch(queries, query, timeoutMs = 180000) {
  const batchSignal = AbortSignal.timeout(timeoutMs);
  const request = (url, options) => fetch(url, {
    ...options,
    signal: AbortSignal.any([batchSignal, AbortSignal.timeout(30000)]),
  });
  const records = [];
  let next = 0;
  let failed = null;
  let reason = null;
  async function worker() {
    while (next < queries.length && failed === null) {
      const index = next++;
      try {
        records.push([index, await query(queries[index], request)]);
      } catch (error) {
        // The lowest failed query is reported, with why it failed.
        if (failed === null || index < failed) {
          failed = index;
          reason = String(error?.name === "TimeoutError" ? error.name : error)
            .slice(0, 500);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queries.length) }, worker));
  console.log(JSON.stringify({records, failed, reason}));
}
"""


def snapshot_batch_timeout() -> float:
    deadline = os.environ.get("MB_E2E_DEADLINE")
    if deadline is None:
        return SNAPSHOT_BATCH_SECONDS
    remaining = float(deadline) - time.monotonic() - SNAPSHOT_CLEANUP_RESERVE
    if remaining <= SNAPSHOT_RESULT_RESERVE:
        raise TimeoutError("Anfra snapshot exhausted its budget before stack cleanup")
    return min(SNAPSHOT_BATCH_SECONDS, remaining)


def write_snapshot(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temporary:
        pending = Path(temporary.name)
        try:
            temporary.write(json.dumps(value, sort_keys=True) + "\n")
            temporary.flush()
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


def read_snapshot_batch(
    output: str, keys: list[str]
) -> tuple[dict[str, Any], str | None]:
    try:
        reply = json.loads(output)
    except ValueError:
        raise AssertionError("Invalid anfra snapshot response") from None
    assert (
        isinstance(reply, dict)
        and reply.keys() - {"reason"} == {"records", "failed"}
        and isinstance(reply["records"], list)
    ), "Invalid anfra snapshot response"
    answers: dict[int, Any] = {}
    for entry in reply["records"]:
        assert (
            isinstance(entry, list)
            and len(entry) == 2
            and type(entry[0]) is int
            and 0 <= entry[0] < len(keys)
        ), "Invalid anfra snapshot index"
        index, value = entry
        assert index not in answers, f"Duplicate anfra snapshot query {keys[index]}"
        answers[index] = value
    failed = reply["failed"]
    if failed is None:
        assert len(answers) == len(keys), "Incomplete anfra snapshot batch"
    else:
        assert (
            type(failed) is int and 0 <= failed < len(keys) and failed not in answers
        ), "Invalid failed anfra snapshot index"
    return (
        {key: answers[index] for index, key in enumerate(keys) if index in answers},
        None if failed is None else keys[failed],
    )


def capture_snapshot(
    stack: E2eStack,
    path: Path,
    endpoint: str,
    script: str,
    queries: Mapping[str, Any],
    *,
    period: str | None = None,
    batch_size: int = SNAPSHOT_BATCH,
) -> dict[str, Any]:
    assert endpoint == "anfra" or re.fullmatch(
        r"anfra-before-[0-9a-f]{12}-[0-9a-f]{32}", endpoint
    ), "Unowned anfra snapshot endpoint"
    keys = list(queries)
    started = time.monotonic()
    answers: dict[str, Any] = {}

    def save(status: str) -> None:
        write_snapshot(
            path.with_suffix(".progress.json"),
            {
                "status": status,
                "expected": len(keys),
                "completed": len(answers),
                "seconds": round(time.monotonic() - started, 3),
            },
        )

    status = "failed"
    try:
        path.unlink(missing_ok=True)
        for offset in range(0, len(keys), batch_size):
            save("running")
            batch = keys[offset : offset + batch_size]
            timeout = snapshot_batch_timeout()
            timeout_ms = int((timeout - SNAPSHOT_RESULT_RESERVE) * 1000)
            try:
                output = stack.compose(
                    "exec",
                    "-T",
                    "api",
                    "node",
                    "--input-type=module",
                    "-e",
                    DISPATCH_SCRIPT + script,
                    stdin=json.dumps(
                        {
                            "endpoint": endpoint,
                            "queries": [queries[key] for key in batch],
                            "period": period,
                            "timeoutMs": timeout_ms,
                        }
                    ),
                    timeout=timeout,
                )
            except subprocess.TimeoutExpired:
                raise TimeoutError("Anfra snapshot subprocess timed out") from None
            completed, failed = read_snapshot_batch(output, batch)
            answers.update(completed)
            reason = json.loads(output).get("reason")
            assert failed is None, f"anfra snapshot query failed: {failed}" + (
                f" ({reason})" if reason else ""
            )
        write_snapshot(path, answers)
        status = "complete"
        return answers
    finally:
        save(status)


GROUPED_SCRIPT = """
import {readFileSync} from 'node:fs';
import {parseQueryResult} from '/app/apps/api/dist/semantic/parse.js';
const {endpoint, queries, period, timeoutMs}=JSON.parse(readFileSync(0,'utf8'));
async function ask(dataset, metrics, field, request, retryInternal) {
  let response;
  for(let attempt=0; attempt<3; attempt++) {
    try {
      response=await request(`http://${endpoint}:7878/api/core.query`, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({dataset, lang:'aql', page_size:10000,
      query:`explore {dimensions {c: ${field}} measures {${metrics.join(', ')}}
        filters {dim_ecommerce_high_level__dates.calendar_date
          | month() == @${period}-01}
        sorts {c asc}}`})
      });
    } catch(error) {
      if(attempt===2) throw new Error(
        `Grouped transport failure ${dataset}|${field}: ${error}`);
      await new Promise(resolve=>setTimeout(resolve,250));
      continue;
    }
    const transient=[429,502,503,504].includes(response.status);
    if(!transient && !(retryInternal && response.status===500 && attempt===0))
      break;
    if(attempt===2) throw new Error(
      `Grouped transient failure ${dataset}|${field}: ${response.status}`);
    await response.arrayBuffer();
    if(transient) await new Promise(resolve=>setTimeout(resolve,250));
  }
  const raw=await response.json();
  return {response, answer: response.ok ? parseQueryResult(raw, "core.query") : raw};
}
// A refused batch splits in halves at once. A refusal is recorded only for one
// metric, so only there is an internal failure retried before it counts. A
// batch whose halves refuse nothing is asked once more: a passing failure still
// answers as one batch, so every answer keeps the scope the pin approves.
async function matrix(dataset, metrics, field, request) {
  const single=metrics.length===1;
  const {response, answer}=await ask(dataset, metrics, field, request, single);
  if(!response.ok) {
    if(single) return {[metrics[0]]:{status:response.status}};
    const middle=Math.floor(metrics.length/2);
    const halves={...await matrix(dataset, metrics.slice(0,middle), field, request),
      ...await matrix(dataset, metrics.slice(middle), field, request)};
    if(response.status!==500
      || Object.values(halves).some(value=>value.status!==200)) return halves;
    const again=await ask(dataset, metrics, field, request, false);
    return again.response.ok ? read(again.answer, metrics) : halves;
  }
  return read(answer, metrics);
}
function read(answer, metrics) {
  if(answer.has_more) throw new Error('Truncated grouped answer');
  return Object.fromEntries(metrics.map(metric=> {
    const position=answer.result.fields.indexOf(metric);
    if(position<0) throw new Error(`Missing metric ${metric}`);
    return [metric, {status:200, scope:metrics,
      records:answer.result.records.map(row=>[row[0], row[position]])}];
  }));
}
await dispatch(queries,
  ({dataset, metrics, field}, request) => matrix(dataset, metrics, field, request),
  timeoutMs);
"""


def grouped_snapshot(stack: E2eStack, endpoint: str, path: Path) -> dict[str, Any]:
    selection = json.loads(GROUPED_QUERIES.read_text())
    blocks = read_repo(CORE_ROOT / "templates/ecommerce/semantic")
    metrics = {
        block.name: [f.name for f in block.fields if f.kind == "metric"]
        for block in blocks
        if block.kind == "dataset"
    }
    queries = {
        f"{dataset}|{field}": {
            "dataset": dataset,
            "field": field,
            "metrics": metrics[dataset],
        }
        for dataset, fields in selection.items()
        for field in fields
    }
    return capture_snapshot(
        stack,
        path,
        endpoint,
        GROUPED_SCRIPT,
        queries,
        period=GROUPED_PERIOD,
        batch_size=GROUPED_BATCH,
    )


if __name__ == "__main__":
    # Each upgrade group writes the answers of its bucket; the pins need both.
    digests = {
        name: answer_digest(json.loads((PINNED_ANSWERS / f"{name}.json").read_text()))
        for name in ("numbers", "grouped")
    }
    pins = json.loads(ANSWERS.read_text()) | digests
    ANSWERS.write_text(json.dumps(pins, indent=2, sort_keys=True) + "\n")
