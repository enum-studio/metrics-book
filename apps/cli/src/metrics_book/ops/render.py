from dataclasses import replace

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Check, Result, sentence
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell

# The doctor row that says no check outside the VM watches it; --strict fails it.
EXTERNAL_CHECK_CODE = "external_check"
# The doctor's two rows on secrets. Whatever holds jobs' database login can forge
# the reports they count, so they are printed and never decide the exit code.
SECRET_REPORT_CODE = "secret_report"


def report_result(
    result: Result, *, fail_checks: bool = False, strict: bool = False
) -> Result:
    if not result.ok or not fail_checks:
        return result
    data = json_value(result.details["data"])
    assert isinstance(data, dict)
    observations = data["checks"]
    assert isinstance(observations, list)
    checks: list[Check] = []
    for observation in observations:
        assert isinstance(observation, dict)
        value = observation["value"]
        assert value is None or isinstance(value, str | int | float)
        checks.append(
            Check(
                code=str(observation["code"]),
                field=str(observation["field"]),
                value=value,
                rule=str(observation["rule"]),
                passed=observation["passed"] is True
                and not (
                    strict
                    and observation["code"] == EXTERNAL_CHECK_CODE
                    and observation["evidence"] == "no_evidence"
                ),
                suggestion=str(observation["suggestion"]),
            )
        )
    if strict and not any(check.code == EXTERNAL_CHECK_CODE for check in checks):
        checks.append(
            Check(
                code=codes.OPS_EXTERNAL_CHECK_MISSING,
                field="monitoring.external_check_url",
                value=None,
                passed=False,
                rule="The api must report the external_check observation.",
                suggestion="Upgrade the api, deploy, then run mb ops doctor --strict.",
            )
        )
    refusals = tuple(
        refuse(
            codes.OPS_EXTERNAL_CHECK_MISSING
            if check.code == codes.OPS_EXTERNAL_CHECK_MISSING
            else codes.OPS_CHECK,
            check.rule,
            field=check.field,
            value=check.value,
            suggestion=check.suggestion,
        ).refusals[0]
        for check in checks
        if not check.passed and check.code != SECRET_REPORT_CODE
    )
    return replace(result, checks=tuple(checks), refusals=refusals)


def render_report(result: Result) -> str:
    data = json_value(result.details["data"])
    assert isinstance(data, dict)
    items, checks = data["items"], data["checks"]
    assert isinstance(items, list) and isinstance(checks, list)
    rows = [
        sentence(refusal)
        for refusal in result.refusals
        if refusal.field == "monitoring.external_check_url"
    ]
    # Checks stay visible when the server returns a full page of measurements.
    for check in checks:
        assert isinstance(check, dict)
        fields = ["evidence", "value", "rule", "suggestion"]
        if check["evidence"] != "no_evidence":
            fields.insert(1, "passed")
        rows.append(
            " | ".join(
                [
                    "Check",
                    cell(check["code"], table=True),
                    cell(check["field"], table=True),
                ]
                + [f"{key}={cell(check[key], table=True)}" for key in fields]
            )
        )
    for item in items:
        assert isinstance(item, dict)
        values = item["values"]
        assert isinstance(values, dict)
        rows.append(
            " | ".join(
                [cell(item["kind"], table=True), cell(item["name"], table=True)]
                + [
                    f"{cell(key, table=True)}={cell(value, table=True)}"
                    for key, value in values.items()
                ]
            )
        )
    return "\n".join(
        [
            f"Ops report | as_of={cell(data['as_of'])} | "
            f"git_sha={cell(data['git_sha'])}",
            *rows[:38],
            f"{max(0, len(rows) - 38)} observations omitted; "
            f"next_cursor={cell(data['next_cursor'])}; full data in --json.",
        ]
    )
