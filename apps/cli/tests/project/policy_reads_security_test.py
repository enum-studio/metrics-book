"""A policy that reads more than the question turns the api's kept answers off.

The api keeps a Cerbos answer for a few seconds and gives it to a later request
that asks the same question (docs/decisions/access.md). That is Cerbos's own
answer only while every condition reads nothing but the question, so
`mb build` records what each policy reads and the api keeps nothing when any
reads more. A project owns its policies, so the shipped ones are checked here
and a project's are read when it builds.
"""

import json
from pathlib import Path

import pytest

from metrics_book.assets import ASSETS
from metrics_book.project.policy_reads import (
    expression_reads,
    policy_expressions,
    policy_reads,
    policy_reads_document,
)

REPOSITORY = Path(__file__).resolve().parents[4]


def project_with(tmp_path: Path, **files: str) -> Path:
    folder = tmp_path / "access/policies"
    folder.mkdir(parents=True)
    for name, text in files.items():
        target = folder / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
    return tmp_path


def rule(expression: str) -> str:
    return f"""
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: dataset
  version: default
  rules:
    - actions: [query]
      effect: EFFECT_ALLOW
      roles: ["*"]
      condition:
        match:
          expr: {expression}
"""


@pytest.mark.parametrize(
    "folder", [REPOSITORY / "examples/ecommerce", ASSETS / "project"]
)
def test_the_shipped_policies_read_only_the_question(folder: Path) -> None:
    assert (folder / "access/policies").is_dir()
    # The walk reads the policies: a walk that found nothing would pass too.
    assert policy_expressions(folder) > 40
    assert policy_reads(folder) == []


@pytest.mark.parametrize(
    "expression",
    [
        '"now // hidden\n() > R.attr.closes"',
        "R.attr.a == 1 // now()",
    ],
)
def test_a_comment_cannot_hide_a_call(tmp_path: Path, expression: str) -> None:
    root = project_with(tmp_path, **{"dataset.yaml": rule(expression)})
    assert [found["file"] for found in policy_reads(root)] == [
        "access/policies/dataset.yaml"
    ]


def test_a_key_written_twice_is_a_read(tmp_path: Path) -> None:
    text = rule("P.id == R.id").replace(
        "expr: P.id == R.id", "expr: P.id == R.id\n          expr: now() > now()"
    )
    root = project_with(tmp_path, **{"dataset.yaml": text})
    assert policy_reads(root) == [
        {
            "file": "access/policies/dataset.yaml",
            "reason": "the file cannot be read",
            "clock": True,
        }
    ]


def test_an_uppercase_extension_is_walked(tmp_path: Path) -> None:
    root = project_with(tmp_path, **{"Dataset.YAML": rule("now() > now()")})
    assert [found["file"] for found in policy_reads(root)] == [
        "access/policies/Dataset.YAML"
    ]


def test_the_reason_never_quotes_the_policy(tmp_path: Path) -> None:
    root = project_with(
        tmp_path,
        **{"dataset.yaml": rule("P.id == 'someone@example.com' && now() > now()")},
    )
    assert "someone@example.com" not in json.dumps(policy_reads(root))


@pytest.mark.parametrize(
    "expression",
    [
        "now() > timestamp('2026-01-01T00:00:00Z')",
        "timestamp(R.attr.opens) < now()",
        "R.attr.owner == request.principal.id",
        "request.aux_data.jwt.sub == P.id",
        "runtime.effectiveDerivedRoles.size() > 0",
        "auxData.jwt.sub == P.id",
        "G.region == R.attr.region",
        "P.scope == 'x'",
        "R.attr.name.lookup(P.id)",
        "R.attr.d.getHours() < 12",
    ],
)
def test_a_condition_that_reads_more_than_the_question_is_reported(
    tmp_path: Path, expression: str
) -> None:
    root = project_with(tmp_path, **{"dataset.yaml": rule(expression)})
    found = policy_reads(root)
    assert [each["file"] for each in found] == ["access/policies/dataset.yaml"]
    assert expression_reads(expression) is not None


def test_an_output_a_variable_and_a_derived_role_are_read_too(
    tmp_path: Path,
) -> None:
    files = {
        "a.yaml": """
resourcePolicy:
  resource: a
  version: default
  rules:
    - actions: [x]
      effect: EFFECT_ALLOW
      roles: ["*"]
      output:
        when:
          ruleActivated: now() > timestamp('2026-01-01T00:00:00Z')
""",
        "b.yaml": """
resourcePolicy:
  resource: b
  version: default
  variables:
    local:
      late: timeSince(timestamp(R.attr.at)) > duration('1h')
  rules: []
""",
        "c.yaml": """
derivedRoles:
  name: c
  definitions:
    - name: c
      parentRoles: ["*"]
      condition:
        match:
          expr: request.resource.attr.x == 1
""",
        "d.yaml": """
exportVariables:
  name: d
  definitions:
    late: now() > timestamp('2026-01-01T00:00:00Z')
""",
    }
    found = policy_reads(project_with(tmp_path, **files))
    assert [each["file"] for each in found] == [
        "access/policies/a.yaml",
        "access/policies/b.yaml",
        "access/policies/c.yaml",
        "access/policies/d.yaml",
    ]


def test_pure_conditions_on_the_question_pass(tmp_path: Path) -> None:
    expression = (
        "has(P.attr.team) && size(R.attr.tags) > 0 && "
        "hasIntersection(P.roles, [R.id + '_viewer']) && "
        "R.attr.tags.exists(t, t.startsWith('domain:'))"
    )
    assert (
        policy_reads(project_with(tmp_path, **{"dataset.yaml": rule(expression)})) == []
    )


def test_a_file_that_cannot_be_read_or_a_missing_folder_reads_unknown(
    tmp_path: Path,
) -> None:
    broken = project_with(tmp_path / "one", **{"dataset.yaml": "a: [unclosed"})
    assert policy_reads(broken) == [
        {
            "file": "access/policies/dataset.yaml",
            "reason": "the file cannot be read",
            "clock": True,
        }
    ]
    missing = policy_reads(tmp_path / "two")
    assert [(each["file"], each["clock"]) for each in missing] == [
        ("access/policies", True)
    ]


@pytest.mark.parametrize(
    "expression,clock",
    [
        ("double(P.attr.limit) > 1.0", False),
        ("request.principal.attr.limit > 1", False),
        ('R.attr.note == "snow()" && double(1) > 0.0', False),
        ('now() > timestamp("2026-01-01T00:00:00Z")', True),
        ("timestamp(R.attr.at).timeSince() < duration('720h')", True),
        ('"now // hidden\n() > R.attr.closes"', True),
    ],
)
def test_it_says_which_reads_may_be_of_the_clock(
    tmp_path: Path, expression: str, clock: bool
) -> None:
    root = project_with(tmp_path, **{"dataset.yaml": rule(expression)})
    assert [each["clock"] for each in policy_reads(root)] == [clock]


def test_the_clock_counts_wherever_in_the_file_it_is_read(tmp_path: Path) -> None:
    # The reason is the first read found; the clock is any of them.
    text = rule("double(1) > 0.0").replace(
        "expr: double(1) > 0.0",
        "all:\n            of:\n              - expr: double(1) > 0.0\n"
        "              - expr: now() > now()",
    )
    root = project_with(tmp_path, **{"dataset.yaml": text})
    assert [each["clock"] for each in policy_reads(root)] == [True]


def test_a_suite_and_its_test_data_are_not_policies(tmp_path: Path) -> None:
    root = project_with(
        tmp_path,
        **{
            "dataset.yaml": rule("has(P.attr.team)"),
            "dataset_test.yaml": rule("now() > timestamp('2026-01-01T00:00:00Z')"),
            "testdata/principals.yaml": rule(
                "now() > timestamp('2026-01-01T00:00:00Z')"
            ),
        },
    )
    assert policy_reads(root) == []


def test_the_baked_document_names_the_files(tmp_path: Path) -> None:
    root = project_with(
        tmp_path, **{"dataset.yaml": rule("now() > timestamp('2026-01-01T00:00:00Z')")}
    )
    document = json.loads(policy_reads_document(root))
    assert document["version"] == 1
    assert [each["file"] for each in document["reads"]] == [
        "access/policies/dataset.yaml"
    ]
    assert (
        json.loads(policy_reads_document(tmp_path / "clean"))["reads"][0]["file"]
        == "access/policies"
    )
