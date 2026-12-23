"""Only deployed declarations select action destinations and request paths."""

import hashlib
from pathlib import Path

import pytest
import yaml
from writes_support import write

from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import (
    has_connection_actions,
    load_connection_operation,
)
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.writes import check_writes


def test_deployed_operation_preserves_binding_and_encodes_fields(
    declared: Path,
) -> None:
    operation = load_connection_operation(declared, "crm", "create_task")
    assert operation.method == "POST"
    assert operation.auth_header == "Authorization"
    assert operation.secret_name == "CONNECTION__CRM__TOKEN"
    assert operation.target({"note": "a/b?é"}) == "/tasks/a%2Fb%3F%C3%A9"
    binding = (
        '["https://crm.example.com","POST","/tasks/{note}","CONNECTION__CRM__TOKEN"]'
    )
    assert operation.digest == hashlib.sha256(binding.encode()).hexdigest()
    assert has_connection_actions(declared)


@pytest.mark.parametrize(
    "name,operation", [("absent", "create_task"), ("crm", "absent")]
)
def test_unknown_connection_or_operation_is_refused(
    declared: Path, name: str, operation: str
) -> None:
    with pytest.raises((ValueError, ProjectError)):
        load_connection_operation(declared, name, operation)


@pytest.mark.parametrize(
    "path",
    [
        "//other/path",
        "/../other",
        "/tasks?other=yes",
        "https://other.test",
        "/tasks/{invalid-name}",
    ],
)
def test_unsafe_deployed_path_cannot_bind(declared: Path, path: str) -> None:
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["allow"][0]["path"] = path
    write(declared, "connections/crm.yml", document)
    with pytest.raises(ValueError, match="connection_path_invalid"):
        load_connection_operation(declared, "crm", "create_task")


def test_ambiguous_credentials_are_refused(declared: Path) -> None:
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["secret_names"].append("CONNECTION__CRM__API_KEY")
    write(declared, "connections/crm.yml", document)
    with pytest.raises(ProjectError, match="one declared"):
        load_connection_operation(declared, "crm", "create_task")


def test_operation_digest_changes_with_destination(declared: Path) -> None:
    before = load_connection_operation(declared, "crm", "create_task")
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["origin"] = "https://another.example.com"
    write(declared, "connections/crm.yml", document)
    after = load_connection_operation(declared, "crm", "create_task")
    assert before.digest != after.digest


def test_check_explains_ambiguous_connection_auth(declared: Path) -> None:
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["secret_names"].append("CONNECTION__CRM__API_KEY")
    write(declared, "connections/crm.yml", document)
    problems = check_writes(declared / "semantic", read_repo(declared / "semantic"))
    refusal = next(
        problem for problem in problems if problem.code == "connections.secrets_invalid"
    )
    assert refusal.field == "secret_names"
    assert refusal.value == 2
    assert "CONNECTION__CRM__TOKEN" in refusal.suggestion


REFUSED_AT = ["errors", "data.create.userErrors"]


@pytest.mark.parametrize(
    "answer,verdict",
    [
        (b'{"errors": [], "data": {"create": {"userErrors": []}}}', "taken"),
        (b'{"errors": {}, "data": {"create": {"userErrors": null}}}', "taken"),
        (b'{"data": {"create": {}}}', "taken"),
        # What would hold the refusal is not there, so nothing says it was done.
        (b"{}", "unclear"),
        (b'{"errors": null, "data": null}', "unclear"),
        (b'{"errors": [], "data": {}}', "unclear"),
        (b'{"errors": {}, "data": {"create": null}}', "unclear"),
        (b'{"data": {"create": {"userErrors": [{"message": "No"}]}}}', "refused"),
        (b'{"errors": [{"message": "No"}], "data": []}', "refused"),
        (b'{"errors": "No"}', "refused"),
        # It may stand for no refusal, and it may not.
        (b'{"errors": ""}', "unclear"),
        (b'{"errors": 0}', "unclear"),
        (b'{"errors": false}', "unclear"),
        # The path cannot be followed.
        (b'{"data": []}', "unclear"),
        (b'{"data": {"create": "done"}}', "unclear"),
        (b"[]", "unclear"),
        (b"null", "unclear"),
        # No JSON.
        (b"", "unclear"),
        (None, "unclear"),
        (b"<html>", "unclear"),
        (b"\xff\xfe", "unclear"),
        (b"[" * 100_000, "unclear"),
    ],
)
def test_a_2xx_is_taken_only_where_no_refusal_stands_in_it(
    declared: Path, answer: bytes | None, verdict: str
) -> None:
    # Without the declaration nobody looks, as before.
    before = load_connection_operation(declared, "crm", "create_task")
    assert before.verdict(answer) == "taken"
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["allow"][0]["refused_at"] = REFUSED_AT
    write(declared, "connections/crm.yml", document)
    operation = load_connection_operation(declared, "crm", "create_task")
    assert operation.verdict(answer) == verdict
    # Outside the digest, so the api's own reading of it still matches.
    assert operation.digest == before.digest


def test_an_answer_with_errors_alone_never_reads_as_done(declared: Path) -> None:
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["allow"][0]["refused_at"] = ["data.create.userErrors"]
    write(declared, "connections/crm.yml", document)
    operation = load_connection_operation(declared, "crm", "create_task")
    for answer in (
        b'{"errors": [{"message": "No"}]}',
        b'{"errors": [{"message": "No"}], "data": null}',
        b'{"errors": [{"message": "No"}], "data": {"create": null}}',
    ):
        assert operation.verdict(answer) == "unclear"


@pytest.mark.parametrize(
    "paths",
    [[], "errors", [""], ["a..b"], ["a.0"], ["a[0]"], ["$.a"], ["a", "a"], ["a"] * 6],
)
def test_a_place_no_answer_can_have_is_refused(declared: Path, paths: object) -> None:
    document = yaml.safe_load((declared / "connections/crm.yml").read_text())
    document["allow"][0]["refused_at"] = paths
    write(declared, "connections/crm.yml", document)
    problems = check_writes(declared / "semantic", read_repo(declared / "semantic"))
    assert "connections.invalid" in [problem.code for problem in problems]
