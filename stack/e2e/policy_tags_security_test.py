"""The template's pii email is masked for a viewer on both warehouses.

The sample customers carry customer_<n>@example.com, tagged pii at the dbt
source. Everyone but a pii reader or an admin gets the tag's mask, sha256, and
the answer, its CSV and the catalog all say so. The anonymous demo principal is
proved in test_demo_project, which runs the anonymous stack.
"""

import re
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
from e2e_support import E2eStack, JobRun

DATASET = "ecommerce_customers"
CUSTOMERS = "dim_customers_base__customers"
EMAILS = (
    f"explore {{ dimensions {{ id: {CUSTOMERS}.customer_id, "
    f"email: {CUSTOMERS}.customer_email }} "
    "sorts { id asc } }"
)
HASH = re.compile(r"h_[0-9a-f]{16}")
REAL = re.compile(r"customer_(\d+)@example\.com")
LIMIT = 200
PEOPLE = {
    "policy-viewer@metrics-book.test": ["viewer"],
    "policy-reader@metrics-book.test": ["viewer", "pii_reader"],
}
VIEWER, READER = PEOPLE
ADMIN = "dev@metrics-book.test"


@pytest.fixture(scope="module")
def people(stack: E2eStack, first_run: JobRun) -> Iterator[None]:
    assert first_run.status == "passed", first_run.error
    admin = stack.signed_in_client(ADMIN)
    for email, roles in PEOPLE.items():
        created = admin.post(
            "/api/v1/admin/access/changes",
            json={
                "kind": "create",
                "email": email,
                "provider": "dev",
                "roles": roles,
                "attributes": {},
            },
        )
        assert created.status_code == 200, created.text
    yield


def ask(stack: E2eStack, who: str, aql: str = EMAILS) -> httpx.Response:
    return stack.signed_in_client(who).post(
        "/api/v1/query",
        json={"dataset": DATASET, "aql": aql, "limit": LIMIT},
    )


def fetch(stack: E2eStack, who: str, path: str) -> httpx.Response:
    return stack.signed_in_client(who).get(path)


def rows(stack: E2eStack, who: str) -> list[list[Any]]:
    response = ask(stack, who)
    assert response.status_code == 200, response.text
    records: list[list[Any]] = response.json()["result"]["records"]
    assert records
    return records


def test_a_viewer_gets_a_stable_hash_of_each_email(
    stack: E2eStack, people: None
) -> None:
    first = rows(stack, VIEWER)
    second = rows(stack, VIEWER)
    assert first == second
    for _, email in first:
        assert HASH.fullmatch(email), email
    # One address, one hash: grouping and joining on the hash still work.
    assert len({email for _, email in first}) == len(first)


def test_a_viewer_answer_names_the_masked_field(stack: E2eStack, people: None) -> None:
    answer = ask(stack, VIEWER).json()
    masked = answer["masked_fields"]
    assert [(m["field"], m["tag"], m["mask"]) for m in masked] == [
        ("email", "pii", "sha256")
    ]


def test_a_filter_on_the_masked_email_is_refused(stack: E2eStack, people: None) -> None:
    aql = (
        f"explore {{ dimensions {{ id: {CUSTOMERS}.customer_id }} "
        f"filters {{ {CUSTOMERS}.customer_email == 'customer_1@example.com' }} }}"
    )
    response = ask(stack, VIEWER, aql)
    assert response.status_code == 403, response.text
    assert response.json()["error"] == "masked_field_filter"


def test_a_sort_on_the_masked_email_is_refused(stack: E2eStack, people: None) -> None:
    aql = (
        f"explore {{ dimensions {{ id: {CUSTOMERS}.customer_id, "
        f"email: {CUSTOMERS}.customer_email }} "
        "sorts { email asc } }"
    )
    response = ask(stack, VIEWER, aql)
    assert response.status_code == 403, response.text
    assert response.json()["error"] == "masked_field_use"


def test_a_viewer_may_count_distinct_emails_but_not_aggregate_them_further(
    stack: E2eStack, people: None
) -> None:
    def measure(who: str, expression: str) -> httpx.Response:
        return ask(
            stack,
            who,
            f"explore {{ measures {{ n: {expression} }} }}",
        )

    counted = measure(VIEWER, f"count_distinct({CUSTOMERS}.customer_email)")
    assert counted.status_code == 200, counted.text
    customers = measure(VIEWER, f"count_distinct({CUSTOMERS}.customer_id)")
    assert customers.status_code == 200, customers.text
    assert counted.json()["result"]["records"] == customers.json()["result"]["records"]
    for function in ("max", "min"):
        refused = measure(VIEWER, f"{function}({CUSTOMERS}.customer_email)")
        assert refused.status_code == 403, (function, refused.text)
        assert refused.json()["error"] == "masked_field_use", function
    # The engine refuses a sum of text before masking looks at it, so count_only
    # is proved by max and min above and a sum is refused for its type.
    summed = measure(VIEWER, f"sum({CUSTOMERS}.customer_email)")
    assert summed.status_code == 400, summed.text
    assert summed.json()["error"] == "invalid_query"
    # A pii reader sees real values, so any aggregate is theirs to compute.
    allowed = measure(READER, f"max({CUSTOMERS}.customer_email)")
    assert allowed.status_code == 200, allowed.text


@pytest.mark.parametrize("who", [READER, ADMIN])
def test_a_pii_reader_and_an_admin_get_the_real_address(
    stack: E2eStack, people: None, who: str
) -> None:
    for customer_id, email in rows(stack, who):
        found = REAL.fullmatch(email)
        assert found, email
        assert int(customer_id.removeprefix("cus_")) == int(found.group(1))


def test_a_pii_reader_answer_names_no_masked_field(
    stack: E2eStack, people: None
) -> None:
    # The answer leaves the key out when nothing in it is masked.
    assert ask(stack, READER).json().get("masked_fields", []) == []


def test_the_csv_of_a_viewer_answer_holds_no_real_address(
    stack: E2eStack, people: None
) -> None:
    answer = ask(stack, VIEWER).json()
    link = httpx.URL(answer["csv_url"]).raw_path.decode()
    download = fetch(stack, VIEWER, link)
    assert download.status_code == 200, download.text
    assert "example.com" not in download.text
    lines = download.text.strip().splitlines()
    assert lines[0].split(",") == ["id", "email"]
    assert len(lines) == answer["total_rows"] + 1
    for line in lines[1:]:
        assert HASH.fullmatch(line.split(",")[1]), line


def test_the_catalog_says_the_email_is_masked_for_a_viewer_only(
    stack: E2eStack, people: None
) -> None:
    def email_field(who: str) -> dict[str, Any]:
        response = fetch(stack, who, f"/api/v1/datasets/{DATASET}")
        assert response.status_code == 200, response.text
        fields: list[dict[str, Any]] = [
            field
            for model in response.json()["models"]
            if model["name"] == CUSTOMERS
            for field in model["fields"]
            if field["name"] == "customer_email"
        ]
        assert len(fields) == 1
        return fields[0]

    viewer = email_field(VIEWER)
    assert viewer["masked"] is True
    assert [(t["name"], t["masked"], t.get("mask")) for t in viewer["policy_tags"]] == [
        ("pii", True, "sha256")
    ]
    reader = email_field(READER)
    assert reader["masked"] is False
    assert [(t["name"], t["masked"]) for t in reader["policy_tags"]] == [("pii", False)]
