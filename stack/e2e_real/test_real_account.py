"""A maintainer's paid run of the whole stack on a real BigQuery account, in Docker on
a server: what test_build_and_copy cannot see without the api, anfra and compose.

    uv run --frozen pytest -n 0 stack/e2e_real/test_real_account.py

docs/agents/checking.md, "The paid tests on a real account", names the variables."""

import json
import os
import signal
import time
from collections.abc import Callable, Iterator
from contextlib import suppress
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
import yaml
from e2e_account import DECOY_LABEL, Account, written
from e2e_compare import answers_agree
from e2e_project import add_own_models
from e2e_redact import private_values, redacted
from e2e_support import E2eStack, make_project, remove_prebuilt, run, running_stack
from preflight import CORE_ROOT, CREDENTIAL, SCALE, STATE, Plan, preflight

from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.semantic_rules.golden import read_golden

EVIDENCE = STATE / "real_account.json"
ADMIN = "dev@metrics-book.test"
SEED = "SOURCES__SAMPLE_ECOMMERCE__SEED"
END_DATE = "SOURCES__SAMPLE_ECOMMERCE__END_DATE"
# The golden answers were recorded with these.
GOLDEN_SCALE = 0.1
GOLDEN_JOBS = {END_DATE: "2026-10-24", SEED: "42"}
# The answers were recorded on DuckDB, which keeps four decimals of a divided amount.
# BigQuery keeps nine, so a sum of such amounts differs by a share of itself.
ROUNDING_SHARE = Decimal("0.000001")
PROBE = {
    "dataset": "ecommerce_sales",
    "aql": "explore { measures { total_net_sales_excl_vat } }",
}
CLOUD = ("BIGQUERY", "GOOGLE", "GCP", "GCLOUD", "CLOUDSDK")
MANIFEST = """
import json, os
from pathlib import Path
folder = Path.from_uri(os.environ['ANFRA_CONFIG_URI'])
print(json.dumps((folder / 'data_sources.yml').read_text()))
"""


@dataclass
class Paid:
    stack: E2eStack
    account: Account
    evidence: dict[str, Any] = field(default_factory=dict)

    def step[T](self, name: str, call: Callable[[], T]) -> T:
        """Runs one part, writes down what BigQuery billed for it, and ends the test
        when the whole run is over its cap."""
        found = self.evidence["steps"][name] = {}
        with self.account.measured(found):
            return call()

    def chain(self, name: str) -> str:
        ended = self.step(name, lambda: self.stack.run_job("chain"))
        assert ended.status == "passed", ended.error
        assert self.stack.served_run() == ended.id
        return ended.id

    def ops(self, *arguments: str) -> tuple[int, str]:
        self.stack.approve_write()
        code, answer = self.stack.cli(*arguments, "--wait", "300")
        return code, json.dumps(answer)


def refuse_live_output(config: pytest.Config) -> None:
    """Only what pytest captures and shows at the end is redacted."""
    if (
        config.option.capture != "fd"
        or config.option.log_cli_level is not None
        or config.getini("log_cli")
    ):
        pytest.fail("Run this without -s, --capture or live logs: they are unredacted.")


def allowed() -> Plan:
    plan = preflight(os.environ)
    if plan.scale != GOLDEN_SCALE:
        raise refuse(
            "e2e_golden_scale",
            f"The golden answers were recorded at scale {GOLDEN_SCALE}.",
            field=SCALE,
            value=plan.scale,
            suggestion=f"Set {SCALE}={GOLDEN_SCALE} for this test.",
        )
    return plan


def jobs_environment(root: Path, **changed: str) -> None:
    path = root / "compose.yml"
    compose = yaml.safe_load(path.read_text())
    environment = compose["services"]["jobs"]["environment"]
    # Without a value: compose takes the key from the process, and no file has it.
    environment.update({CREDENTIAL: None, **changed})
    path.write_text(yaml.safe_dump(compose, sort_keys=False))


def end(number: int, _: Any) -> None:
    raise SystemExit(128 + number)


@pytest.fixture(scope="module")
def paid(request: pytest.FixtureRequest) -> Iterator[Paid]:
    refuse_live_output(request.config)
    try:
        plan = allowed()
    except RefusalError as error:
        pytest.fail(json.dumps([asdict(item) for item in error.refusals]))
    os.environ.setdefault("MB_E2E_RUN_ID", uuid4().hex)
    signal.signal(signal.SIGTERM, end)
    # No dataset has this installation's label until the stack's own is known.
    account = Account(plan.settings, str(uuid4()), plan.total_bytes)
    evidence: dict[str, Any] = {
        "status": "failed",
        "started_at": datetime.now(UTC).isoformat(),
        "deleted_first": account.start_empty(plan.drop),
        "steps": {},
    }

    def prepare(root: Path) -> None:
        add_own_models(root, today=datetime.now(UTC).date(), left_out=plan.leave_out)
        path = root / "stack.yml"
        path.write_text(path.read_text().replace("provider: sops", "provider: env"))
        jobs_environment(root, **GOLDEN_JOBS)

    def project(parent: Path, warehouse: str) -> Path:
        return make_project(
            parent,
            warehouse,
            group="real_account",
            warehouse_settings=plan.settings,
            prepare=prepare,
        )

    try:
        with running_stack(
            "bigquery", group="real_account", project_factory=project
        ) as stack:
            # Nothing builds before a test asks: the project has no schedule.
            (row,) = stack.sql(
                "jobs_rw", "metrics_book", "select id::text as id from installation"
            )
            account.installation = row["id"]
            try:
                yield Paid(stack, account, evidence)
            finally:
                # Before the datasets go, so that no job makes another.
                with suppress(Exception):
                    stack.compose("stop", "jobs")
                evidence["cleanup"] = account.clean_up(keep=plan.keep)
                evidence["billed_bytes"] = account.billed_so_far()
    finally:
        # One that is not this installation's is named and left where it is.
        evidence["left_in_the_project"] = sorted(account.datasets())
        text = redacted(written(evidence), private_values(os.environ))
        EVIDENCE.write_text(text)
        # The images mb dev up built; what is left fails the session.
        remove_prebuilt()
    assert not evidence["cleanup"]["failed"], evidence["cleanup"]["failed"]


def golden_answer(client: httpx.Client, entry: dict[str, Any]) -> dict[str, Any]:
    query = {name: entry[name] for name in ("dataset", "aql")}
    response = client.post("/api/v1/query", json={**query, "limit": 1000})
    whole = response.status_code == 200 and not response.json()["has_more"]
    answer = response.json() if whole else {"result": {"records": []}, "columns": []}
    rows = answer["result"]["records"]
    asked = entry["expected"], rows, answer["columns"]
    tolerance = Decimal(str(entry.get("tolerance", 0)))
    return {
        "question": entry["question"],
        "status": response.status_code,
        "passed": whole and answers_agree(*asked, tolerance, ROUNDING_SHARE),
        "to_the_last_decimal": whole and answers_agree(*asked, tolerance, Decimal(0)),
        "expected": entry["expected"],
        "actual": rows,
    }


def refuse_the_key_outside_jobs(stack: E2eStack) -> None:
    values = private_values(os.environ)
    holders = set()
    for process in stack.containers():
        # Its environment, command, labels and mounts.
        found = run(["docker", "inspect", process["ID"]])
        if any(json.dumps(value)[1:-1] in found for value in values):
            holders.add(process["Service"])
    assert holders == {"jobs"}


def refuse_a_way_from_anfra_to_the_cloud(stack: E2eStack) -> None:
    values = private_values(os.environ)
    processes = [c for c in stack.containers() if c["Service"] == "anfra"]
    assert processes
    for process in processes:
        (found,) = json.loads(run(["docker", "inspect", process["ID"]]))
        variables = [each.partition("=") for each in found["Config"]["Env"]]
        named = [name for name, _, _ in variables if any(c in name for c in CLOUD)]
        assert named == []
        # Counted, so that a failure repeats no value.
        assert sum(v in text for _, _, text in variables for v in values) == 0
        assert not found["HostConfig"]["ExtraHosts"]
        # Its one network has no way out.
        networks = stack.networks()
        assert set(found["NetworkSettings"]["Networks"]) == {networks["query"]["Name"]}
        assert networks["query"]["Internal"] is True
    manifest = stack.jobs_python(MANIFEST, user="1001:1000")
    assert sum(value in manifest for value in values) == 0
    sources = yaml.safe_load(manifest)["data_sources"].values()
    assert {source["type"] for source in sources} == {"duckdb"}


def test_the_whole_stack_on_a_real_account(paid: Paid) -> None:
    stack, evidence = paid.stack, paid.evidence
    first = paid.chain("first_chain")
    refuse_the_key_outside_jobs(stack)
    refuse_a_way_from_anfra_to_the_cloud(stack)
    client = stack.signed_in_client(ADMIN)
    stack.login(ADMIN, "admin")

    def answer() -> Any:
        response = client.post("/api/v1/query", json=PROBE)
        assert response.status_code == 200, response.text
        return response.json()["result"]["records"]

    golden, problems = read_golden(CORE_ROOT / "templates/ecommerce/semantic")
    assert golden and not problems, problems
    answers = evidence["golden_questions"] = []

    def ask() -> None:
        for entry in golden:
            answers.append(golden_answer(client, entry))
            time.sleep(1.1)  # The api takes 60 queries a minute from one person.

    paid.step("golden_questions", ask)
    # A question is DuckDB's to answer, so BigQuery ran nothing for it.
    assert evidence["steps"]["golden_questions"]["bigquery"]["billed_bytes"] == 0
    wrong = [each for each in answers if not each["passed"]]
    assert not wrong, wrong
    before = answer()

    jobs_environment(stack.root, **{**GOLDEN_JOBS, SEED: "43"})
    stack.compose("up", "-d", "--no-deps", "--force-recreate", "jobs")
    second = paid.chain("second_chain")
    after = answer()
    assert after != before

    code, answered = paid.step(
        "rollback", lambda: paid.ops("rollback", "--expect", second)
    )
    assert code == 0, answered
    assert (stack.served_run(), answer()) == (first, before)
    for arguments, refusal in (
        (("rollback", "--expect", second), "rollback_run_changed"),
        (("bench", "--scale", "0.1"), "benchmark_warehouse_bills"),
    ):
        code, answered = paid.ops(*arguments)
        assert code == 1 and refusal in answered, answered
    assert (stack.served_run(), answer()) == (first, before)

    paid.account.add_decoy("e2e_decoy", {DECOY_LABEL: paid.account.installation})
    pruned = paid.step("prune", lambda: stack.run_job("prune"))
    assert pruned.status == "passed", pruned.error
    evidence["prune"] = stack.steps(pruned.id)
    assert "e2e_decoy" in paid.account.datasets()
    assert (stack.served_run(), answer()) == (first, before)
    evidence["status"] = "passed"
