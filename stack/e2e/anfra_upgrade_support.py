"""Compare pinned engine versions on one published sample warehouse.

Regenerate the pin after reviewing the retained sample answers:

    MB_TEST_ROTATION_BASE=HEAD uv run pytest stack/e2e/test_anfra_upgrade.py -q
    PYTHONPATH=. uv run python stack/e2e/anfra_upgrade_support.py

The first command retains answers even when the existing digest is missing or
outdated. The second writes their digests. Rerun the tests to verify the pin.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import time
from collections.abc import Iterator, Mapping
from contextlib import ExitStack, contextmanager
from copy import deepcopy
from datetime import UTC, datetime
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

BASELINE = (
    "ghcr.io/holistics/anfra:0.14.2@sha256:"
    "221e05ed89d441eb8e6f0a4e2400214c1a90e99e27226651c15f74a97d4daf39"
)

# Anfra 0.14.2 emits the node helper only. The current compose target still
# requires both helpers. Keep the baseline's extraction offline as well.
BASELINE_DOCKERFILE = r"""
FROM ${BASE_IMAGE} AS baseline_sidecars
USER 1000:1000
WORKDIR /tmp/anfra-bootstrap
RUN --network=none export ANFRA_HOME=/tmp/anfra-unpack \
  ANFRA_NO_UPDATE_NOTIFIER=1 ANFRA_QUERY_CACHE_ENABLED=0 \
  && anfra validate \
  && anfra ingest \
  && test -x /tmp/anfra-unpack/sidecars/anfra-node-*

FROM project AS baseline
COPY --from=baseline_sidecars --chown=0:0 --chmod=0555 \
  /tmp/anfra-unpack/sidecars/anfra-node-* /home/anfra/.anfra/sidecars/
USER 0
# The baseline answers as 0.14.2 always did: it predates the core's settings.
RUN rm /repo/.anfra/config.yml \
  && ln -s /data/anfra_config/data_sources.yml /repo/.anfra/data_sources.yml
USER 1000:1000
"""

# The historical engine materializes its node sidecar under its writable home.
# Only its test container uses the original private executable tmpfs.
BASELINE_COMPOSE = """\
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
    tmpfs: !override
      - /tmp:size=64m
      - /run/anfra_credentials:size=1m,uid=1000,gid=1000,mode=0700
      - /home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec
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

GROUPED_QUERIES = CORE_ROOT / "stack/e2e/anfra_grouped_queries.json"
SUMMARY_FIELDS = (
    "changed_contexts",
    "null_to_number",
    "added_numeric_rows",
    "added_null_rows",
    "after",
    "changes_sha256",
)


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


def expected_changes() -> dict[str, Any]:
    decision = (CORE_ROOT / "docs/decisions/anfra.md").read_text()
    section = decision.split("### Phase 8 expected_changes\n", 1)[1]
    block = section.split("```yaml\n", 1)[1].split("```", 1)[0]
    value = yaml.safe_load(block)
    assert isinstance(value, dict)
    return value


def approved_grouped() -> dict[str, Any]:
    return {
        entry["metric"]: {
            name: number(entry[name]) if name == "after" else entry[name]
            for name in SUMMARY_FIELDS
        }
        for entry in expected_changes()["expected_changes"]
        if entry["grain"] == "grouped"
    }


def number(value: Any) -> str | None:
    if value is None:
        return None
    decimal = Decimal(str(value))
    assert decimal.is_finite(), value
    if decimal == 0:
        return "0"
    text = format(decimal, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def member(value: Any, kind: str | None) -> Any:
    if value is None:
        return None
    if kind == "number":
        return number(value)
    if kind == "date":
        return calendar_date(value)
    if kind == "datetime":
        instant = datetime.fromisoformat(value)
        # The sample timestamps and both engine query sessions use UTC.
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=UTC)
        return instant.astimezone(UTC).isoformat()
    return value


def grouped_records(answer: dict[str, Any], kind: str | None) -> dict[str, list[Any]]:
    rows = {
        json.dumps(member(row[0], kind)): [member(row[0], kind), number(row[1])]
        for row in answer["records"]
    }
    assert len(rows) == len(answer["records"]), "Repeated grouped dimension member"
    return rows


def grouped_changes(
    before: dict[str, Any],
    after: dict[str, Any],
    types: Mapping[str, str | None],
    *,
    expected_refusals: frozenset[tuple[str, str, int]] = frozenset(),
) -> dict[str, list[dict[str, Any]]]:
    assert before.keys() == after.keys(), "Grouped query selection changed"
    changes: dict[str, list[dict[str, Any]]] = {}
    checked_refusals = set()
    for key in sorted(before):
        dataset, field = key.split("|")
        assert before[key].keys() == after[key].keys(), key
        for metric, old in before[key].items():
            new = after[key][metric]
            # Compiler v2 refuses with 422 query_invalid what the baseline's
            # compiler refused with a 500; any other status stays as it was.
            moved = 422 if old["status"] == 500 else old["status"]
            assert new["status"] == moved, (key, metric, old, new)
            if old["status"] != 200:
                refusal = (key, metric, old["status"])
                assert refusal in expected_refusals, (
                    "Unexpected grouped refusal",
                    refusal,
                )
                checked_refusals.add(refusal)
                continue
            assert old["scope"] == new["scope"], (key, metric, "scope")

            old_rows = grouped_records(old, types[field])
            new_rows = grouped_records(new, types[field])
            assert old_rows.keys() <= new_rows.keys(), (key, metric, "removed row")
            changed = []
            for identity, row in old_rows.items():
                current = new_rows[identity]
                if row[1] != current[1]:
                    assert row[1] is None, (key, metric, row, current)
                    changed.append([row[0], row[1], current[1]])
            added = [new_rows[k] for k in new_rows.keys() - old_rows.keys()]
            if changed or added:
                changes.setdefault(f"{dataset}.{metric}", []).append(
                    {
                        "field": field,
                        "scope": old["scope"],
                        "changed": sorted(changed, key=json.dumps),
                        "added": sorted(added, key=json.dumps),
                    }
                )
    assert checked_refusals == expected_refusals, (
        "Missing grouped refusals",
        expected_refusals - checked_refusals,
    )
    return changes


def expected_grouped_refusals() -> frozenset[tuple[str, str, int]]:
    # The full warning oracle pins the same 63 customer and 517 inventory
    # refusals. Selection's approved digest pins the exact dimension identities.
    selection = json.loads(GROUPED_QUERIES.read_text())
    customer_models = {
        "fct_orders_base__orders",
        "fct_ecommerce_high_level__customer_lifetimes",
        "fct_ecommerce_high_level__cohort_months",
        "fct_planning_base__daily_targets",
    }
    inventory_metrics = {
        "average_number_of_units_sold_per_week",
        "full_price_sell_through_rate",
        "gross_margin_return_on_inventory",
        "inventory_turnover_ratio",
        "latest_number_of_units_on_hand",
        "latest_share_of_variants_out_of_stock",
        "latest_total_dead_stock_value_at_cost_excl_vat",
        "latest_total_stock_value_at_cost_excl_vat",
        "latest_weeks_of_stock_cover",
        "opening_number_of_units_on_hand",
        "sell_through_rate",
    }
    return frozenset(
        [
            ("ecommerce_customers|" + field, "number_of_active_customers", 500)
            for field in selection["ecommerce_customers"]
            if field.split(".")[0] in customer_models
        ]
        + [
            ("ecommerce_inventory|" + field, metric, 500)
            for field in selection["ecommerce_inventory"]
            for metric in inventory_metrics
        ]
    )


def grouped_summary(changes: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    summary = {}
    for metric, contexts in changes.items():
        rows = [row for context in contexts for row in context["changed"]]
        added = [row for context in contexts for row in context["added"]]
        values = {row[2] for row in rows} | {
            row[1] for row in added if row[1] is not None
        }
        assert len(values) <= 1, (metric, values)
        summary[metric] = {
            "changed_contexts": len(contexts),
            "null_to_number": len(rows),
            "added_numeric_rows": sum(row[1] is not None for row in added),
            "added_null_rows": sum(row[1] is None for row in added),
            "after": next(iter(values)) if values else None,
            "changes_sha256": hashlib.sha256(
                json.dumps(sorted(contexts, key=lambda c: c["field"])).encode()
            ).hexdigest(),
        }
    return summary


@contextmanager
def engine_versions(stack: E2eStack) -> Iterator[dict[str, str]]:
    # The baseline takes no credentials and can reach only the query network.
    assert stack.warehouse == "duckdb"
    runtime = existing_stack(locate(stack.root, CORE_ROOT), SubprocessExecutor())
    project = load_project(stack.root)
    manifest = load_manifest(stack.root).applying_to(project.stack)
    names = " ".join(
        secret.name for secret in manifest.for_container("anfra") if not secret.held_by
    )
    owner = uuid4().hex
    baseline = e2e_name(stack.group, stack.warehouse, "anfra_baseline", owner)
    hostname = "anfra-before-" + baseline.removeprefix("mb_e2e_").replace("_", "-")
    endpoints = {"before": hostname, "after": "anfra"}

    def compose(*arguments: str, stdin: str | None = None, timeout: float = 30) -> str:
        return run(
            list(runtime.compose("--file", str(baseline_compose), *arguments)),
            cwd=stack.root,
            env=runtime.environment(),
            stdin=stdin,
            timeout=timeout,
        )

    def remove_baseline() -> None:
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
        temporary = Path(directory)
        baseline_compose = temporary / "compose.yml"
        baseline_compose.write_text(
            BASELINE_COMPOSE.format(
                hostname=hostname,
                project_compose=json.dumps(str(stack.root / "compose.yml")),
                image=baseline,
                labels=json.dumps({**resource_labels(), ENGINE_OWNER: owner}),
            )
        )
        dockerfile = CORE_ROOT / "stack/project/anfra.Dockerfile"
        baseline_file = temporary / dockerfile.name
        baseline_file.write_text(dockerfile.read_text() + BASELINE_DOCKERFILE)
        ignore_file = dockerfile.with_suffix(".Dockerfile.dockerignore")
        shutil.copyfile(ignore_file, baseline_file.with_name(ignore_file.name))
        with docker_builds():
            run(
                [
                    "docker",
                    "build",
                    "--quiet",
                    "--file",
                    str(baseline_file),
                    "--target",
                    "baseline",
                    "--build-arg",
                    f"BASE_IMAGE={BASELINE}",
                    "--build-arg",
                    f"JOBS_IMAGE={stack.jobs_image}",
                    "--build-arg",
                    f"SECRETS_PROVIDER={project.stack.secrets_provider}",
                    "--build-arg",
                    f"ANFRA_ENV_NAMES={names}",
                    "--tag",
                    baseline,
                    str(stack.root),
                ]
            )
            cleanup.callback(run, ["docker", "image", "rm", baseline], timeout=30)
        canonical = set(compose("ps", "--quiet", "anfra").splitlines())
        assert canonical, "expected a running current Anfra container"
        cleanup.callback(remove_baseline)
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
        assert versions == {"before": "0.14.2", "after": "0.26.0"}, versions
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
    document = expected_changes()
    scope = document["grouped_scope"]
    selection = json.loads(GROUPED_QUERIES.read_text())
    assert (
        hashlib.sha256(json.dumps(selection, sort_keys=True).encode()).hexdigest()
        == (scope["queries_sha256"])
    )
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
    assert len(queries) == scope["queries"]
    return capture_snapshot(
        stack,
        path,
        endpoint,
        GROUPED_SCRIPT,
        queries,
        period=scope["period"],
        batch_size=GROUPED_BATCH,
    )


def compare_grouped(stack: E2eStack, snapshots: dict[str, dict[str, Any]]) -> None:
    blocks = read_repo(CORE_ROOT / "templates/ecommerce/semantic")
    types = {
        f"{block.name}.{field.name}": field.type
        for block in blocks
        if block.kind == "model"
        for field in block.fields
        if field.kind == "dimension"
    }
    state = CORE_ROOT / ".metrics_book/state/anfra-grouped-upgrade" / stack.warehouse
    state.mkdir(parents=True, exist_ok=True)
    for version, answer in snapshots.items():
        (state / f"{version}.json").write_text(json.dumps(answer) + "\n")
    refusals = expected_grouped_refusals()
    changes = grouped_changes(
        snapshots["before"], snapshots["after"], types, expected_refusals=refusals
    )
    comparisons = sum(len(metrics) for metrics in snapshots["before"].values())
    coverage = {
        "numeric_comparisons": comparisons - len(refusals),
        "expected_refusals_checked": len(refusals),
        "unaccounted": 0,
    }
    (state / "coverage.json").write_text(json.dumps(coverage, indent=2) + "\n")
    print("Grouped upgrade coverage:", coverage)
    actual = grouped_summary(changes)
    (state / "changes.json").write_text(json.dumps(changes, indent=2) + "\n")
    (state / "summary.json").write_text(json.dumps(actual, indent=2) + "\n")
    assert actual == approved_grouped(), f"Unapproved grouped answers: {state}"


if __name__ == "__main__":
    # Each upgrade group writes the answers of its bucket; the pins need both.
    digests = {
        name: answer_digest(json.loads((PINNED_ANSWERS / f"{name}.json").read_text()))
        for name in ("numbers", "grouped")
    }
    (CORE_ROOT / "stack/e2e/anfra_answers.json").write_text(
        json.dumps(digests, indent=2, sort_keys=True) + "\n"
    )
