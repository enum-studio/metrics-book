import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.project import parse_yaml

ROOT = Path(__file__).resolve().parents[4]


def test_shipped_example_policies_allow_previews() -> None:
    from metrics_book.checks.preview_attributes import findings

    assert list(findings(ROOT / "examples/ecommerce")) == []


@pytest.mark.parametrize(
    "expression",
    [
        "P.attr.region == R.attr.region",
        "request.principal.attr.region == 'DK'",
        'P["attr"]["region"] == "DK"',
        "has(P.attr.region)",
        "request['princi' + 'pal'].attr.region == 'DK'",
        "V.identity.attr.region == 'DK'",
        '!("contractor" in P.roles)',
        "hasIntersection(P.roles, ['contractor']) == false",
        "P.roles.exists(role, role != 'contractor')",
        'size(P.roles.filter(r, r == "contractor")) == 0',
        'P.roles.all(r, r in ["finance_viewer"])',
        '"contractor" in P.roles ? R.attr.x == "never" : true',
        "size(P.roles) == 1",
        "P.roles.map(r, r)",
        'P.roles == ["finance_viewer"]',
        'P.roles != ["contractor"]',
        '!(P.roles.exists(r, r == "contractor"))',
        'P.roles.exists(r, r == "contractor") == false',
        'not("contractor" in P.roles)',
        '"contractor" not in P.roles',
        '"finance_viewer" in P.roles || !("contractor" in P.roles)',
        'R.attr.public // "\n|| !("contractor" in P.roles) // "',
        "R.attr.x == r'\\' || !('contractor' in P.roles) || R.attr.y == '\\''",
        '!("contractor_dr" in runtime.effectiveDerivedRoles)',
        "!V.contractor",
        "none",
        "none_direct",
        "not_direct",
        "EFFECT_DENY",
    ],
)
@pytest.mark.parametrize("enabled", [True, False])
def test_preview_attributes_require_explicit_disable(
    tmp_path: Path, expression: str, enabled: bool
) -> None:
    stack = parse_yaml("stack.yml", (ROOT / "examples/ecommerce/stack.yml").read_text())
    stack["reports"] = {"previews": enabled}
    (tmp_path / "stack.yml").write_text(yaml.safe_dump(stack))
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("<html><body>report</body></html>")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    policy: dict[str, Any] = {
        "apiVersion": "api.cerbos.dev/v1",
        "resourcePolicy": {
            "resource": "dataset",
            "version": "default",
            "variables": {"local": {"identity": {"expr": "P"}}},
            "rules": [
                {
                    "actions": ["query"],
                    "effect": expression
                    if expression == "EFFECT_DENY"
                    else "EFFECT_ALLOW",
                    "roles": ["viewer"],
                    "condition": {
                        "match": {
                            "expr": "true"
                            if expression == "EFFECT_DENY"
                            else expression
                        }
                    },
                }
            ],
        },
    }
    if "V.identity" not in expression:
        policy["resourcePolicy"].pop("variables")
    if expression in {"!V.contractor", "none"}:
        policy["resourcePolicy"]["variables"] = {
            "local": {"contractor": {"expr": "'contractor' in P.roles"}}
        }
    if expression == "none":
        policy["resourcePolicy"]["rules"][0]["condition"]["match"] = {
            "none": {"of": [{"expr": "V.contractor"}]}
        }
    if expression in {"none_direct", "not_direct"}:
        policy["resourcePolicy"]["rules"][0]["condition"]["match"] = {
            expression.removesuffix("_direct"): {
                "of": [{"expr": "'contractor' in P.roles"}]
            }
        }
    (policies / "dataset.yaml").write_text(yaml.safe_dump(policy))
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.preview_attributes",
            str(tmp_path / "stack.yml"),
        ],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == (1 if enabled else 0), result.stdout + result.stderr
    if enabled:
        finding = json.loads(result.stdout.splitlines()[0])
        assert finding["code"] == "report.preview.attributes"
        assert finding["field"] == "reports.previews"
        assert finding["value"] == "access/policies/dataset.yaml"
        assert finding["rule"]
        assert "reports: { previews: false }" in finding["suggestion"]
    else:
        assert result.stdout == ""


@pytest.mark.parametrize(
    "expression",
    [
        "'finance_viewer' in P.roles",
        "R.attr.role in P.roles",
        "'viewer' in request.principal.roles",
        "'viewer' in P['roles']",
        "('viewer' in (P.roles))",
        "P.roles.exists(r, r == 'finance_viewer')",
        "R.attr.public && ('finance_viewer' in P.roles || 'viewer' in P.roles)",
        "!R.attr.private && 'viewer' in P.roles",
        "R.attr.tags.exists(tag, tag.substring(7) + '_viewer' in P.roles)",
    ],
)
def test_positive_role_membership_allows_previews(
    tmp_path: Path, expression: str
) -> None:
    from metrics_book.checks.preview_attributes import findings

    (tmp_path / "stack.yml").write_text(
        (ROOT / "examples/ecommerce/stack.yml").read_text()
    )
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("report")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    (policies / "dataset.yaml").write_text(
        yaml.safe_dump(
            {
                "resourcePolicy": {
                    "resource": "dataset",
                    "rules": [
                        {
                            "roles": ["viewer"],
                            "actions": ["query"],
                            "effect": "EFFECT_ALLOW",
                            "condition": {"match": {"expr": expression}},
                        }
                    ],
                },
            }
        )
    )
    assert list(findings(tmp_path)) == []


@pytest.mark.parametrize(
    "role_expression",
    [
        "hasIntersection(P.roles, ['viewer'])",
        "hasIntersection(request.principal.roles, ['viewer'])",
        "request.resource.attr.public && hasIntersection(P.roles, ['viewer'])",
    ],
)
def test_dataset_role_reads_refuse_previews_even_with_unrelated_ops_attributes(
    tmp_path: Path,
    role_expression: str,
) -> None:
    stack = (ROOT / "examples/ecommerce/stack.yml").read_text()
    (tmp_path / "stack.yml").write_text(stack)
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("report")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    for kind, expr in (
        ("dataset", role_expression),
        ("ops", "P.attr.principal_kind == 'person'"),
    ):
        (policies / f"{kind}.yaml").write_text(
            yaml.safe_dump(
                {
                    "resourcePolicy": {
                        "resource": kind,
                        "rules": [{"condition": {"match": {"expr": expr}}}],
                    }
                }
            )
        )
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.preview_attributes",
            str(tmp_path / "stack.yml"),
        ],
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == 1, result.stdout + result.stderr
    assert json.loads(result.stdout)["code"] == "report.preview.attributes"


@pytest.mark.parametrize("same_name_constants", [False, True])
def test_imported_derived_role_attribute_is_refused(
    tmp_path: Path, same_name_constants: bool
) -> None:
    from metrics_book.checks.preview_attributes import findings

    (tmp_path / "stack.yml").write_text(
        (ROOT / "examples/ecommerce/stack.yml").read_text()
    )
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("report")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    (policies / "dataset.yaml").write_text(
        yaml.safe_dump(
            {
                "resourcePolicy": {
                    "resource": "dataset",
                    "importDerivedRoles": ["scoped"],
                }
            }
        )
    )
    (policies / "scoped.yaml").write_text(
        yaml.safe_dump(
            {
                "derivedRoles": {
                    "name": "scoped",
                    "definitions": [
                        {
                            "name": "region",
                            "condition": {
                                "match": {"expr": "P.attr.region == R.attr.region"}
                            },
                        }
                    ],
                }
            }
        )
    )
    if same_name_constants:
        (policies / "zz_constants.yaml").write_text(
            yaml.safe_dump(
                {
                    "apiVersion": "api.cerbos.dev/v1",
                    "exportConstants": {
                        "name": "scoped",
                        "definitions": {"public": True},
                    },
                }
            )
        )
    measured = list(findings(tmp_path))
    assert len(measured) == 1
    assert measured[0]["value"] == "access/policies/dataset.yaml"


def test_principal_policy_cannot_narrow_a_role_preview(tmp_path: Path) -> None:
    from metrics_book.checks.preview_attributes import findings

    (tmp_path / "stack.yml").write_text(
        (ROOT / "examples/ecommerce/stack.yml").read_text()
    )
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("report")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    document: dict[str, Any] = {
        "principalPolicy": {
            "principal": "alice",
            "version": "default",
            "rules": [
                {
                    "resource": "dataset",
                    "actions": [{"action": "query", "effect": "EFFECT_DENY"}],
                }
            ],
        }
    }
    path = policies / "alice.yaml"
    path.write_text(yaml.safe_dump(document))
    assert len(list(findings(tmp_path))) == 1
    document["principalPolicy"]["rules"][0]["resource"] = "ops"
    path.write_text(yaml.safe_dump(document))
    assert list(findings(tmp_path)) == []


def test_preview_check_refuses_symlink_before_reading_policy(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").write_text(
        (ROOT / "examples/ecommerce/stack.yml").read_text()
    )
    apps = project / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("report")
    policies = project / "access/policies"
    policies.mkdir(parents=True)
    outside = tmp_path / "outside.yaml"
    outside.write_text("fixture: not-a-policy\n")
    outside.chmod(0)
    link = policies / "dataset.yaml"
    link.symlink_to(outside)
    try:
        result = subprocess.run(
            [sys.executable, "-m", "metrics_book.checks.preview_attributes", str(link)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 1
        measured = json.loads(result.stdout)
        assert measured["code"] == "project.unusable"
        assert "symlink" in measured["rule"]
    finally:
        outside.chmod(0o600)


def test_preview_policy_check_is_planned_for_a_policy_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.registry import checks_for, invocations

    (tmp_path / "stack.yml").write_text(
        (ROOT / "examples/ecommerce/stack.yml").read_text()
    )
    policy = tmp_path / "access/policies/dataset.yaml"
    policy.parent.mkdir(parents=True)
    policy.write_text("resourcePolicy: { resource: dataset }\n")
    monkeypatch.chdir(tmp_path)
    path = Path("access/policies/dataset.yaml")
    selected = [
        check
        for check in checks_for([path], all=False)
        if check.name == "preview_attributes"
    ]
    assert len(selected) == 1
    planned = invocations(selected[0], [path])
    assert len(planned) == 1
    assert planned[0].argv[-4:] == (
        "-m",
        "metrics_book.checks.preview_attributes",
        "--",
        str(path),
    )


@pytest.mark.parametrize(
    ("enabled", "expression", "resource", "compiler_fixture"),
    [
        (True, "P.attr.region == 'DK'", "dataset", "testkit_cerbos"),
        (True, "P.attr.region == 'DK'", "data*", None),
        (True, "P.attr.region == 'DK'", "*", None),
        (True, "'viewer' in P.roles", "dataset", None),
        (True, "'viewer' in P.roles", "data*", None),
        (True, "'viewer' in P.roles", "*", None),
        (False, "P.attr.region == 'DK'", "dataset", None),
        (False, "P.attr.region == 'DK'", "data*", None),
        (False, "P.attr.region == 'DK'", "*", None),
        (False, "'viewer' in P.roles", "dataset", None),
        (False, "'viewer' in P.roles", "data*", None),
        (False, "'viewer' in P.roles", "*", None),
    ],
)
def test_role_policy_attributes_cannot_narrow_preview(
    request: pytest.FixtureRequest,
    tmp_path: Path,
    resource: str,
    expression: str,
    enabled: bool,
    compiler_fixture: str | None,
) -> None:
    from metrics_book.checks.preview_attributes import findings

    stack = parse_yaml("stack.yml", (ROOT / "examples/ecommerce/stack.yml").read_text())
    stack["reports"] = {"previews": enabled}
    (tmp_path / "stack.yml").write_text(yaml.safe_dump(stack))
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text("report")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    (policies / "scoped.yaml").write_text(
        yaml.safe_dump(
            {
                "apiVersion": "api.cerbos.dev/v1",
                "rolePolicy": {
                    "role": "viewer",
                    "version": "default",
                    "scope": "shop",
                    "rules": [
                        {
                            "resource": resource,
                            "allowActions": ["query"],
                            "condition": {"match": {"expr": expression}},
                        }
                    ],
                },
            }
        )
    )
    if resource == "dataset" and enabled and "attr" in expression:
        assert compiler_fixture is not None
        compiler = request.getfixturevalue(compiler_fixture)
        compiled = compiler.compile(policies)
        assert compiled.returncode == 0, compiled.stdout + compiled.stderr
    measured = list(findings(tmp_path))
    assert len(measured) == int(enabled and "attr" in expression)
    if measured:
        assert measured[0]["code"] == "report.preview.attributes"
        assert measured[0]["value"] == "access/policies/scoped.yaml"


def test_pages_without_reports_still_refuse_personal_dataset_policies(
    tmp_path: Path,
) -> None:
    from metrics_book.checks.preview_attributes import findings, project_of

    stack = parse_yaml("stack.yml", (ROOT / "examples/ecommerce/stack.yml").read_text())
    (tmp_path / "stack.yml").write_text(yaml.safe_dump(stack))
    pages = tmp_path / "pages"
    pages.mkdir()
    page = pages / "overview.yml"
    page.write_text("page: Overview\nsections: []\n")
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    (policies / "dataset.yaml").write_text(
        "apiVersion: api.cerbos.dev/v1\nresourcePolicy:\n"
        "  resource: dataset\n  version: default\n  rules:\n"
        "    - actions: [query]\n      effect: EFFECT_ALLOW\n"
        "      roles: [viewer]\n      condition:\n"
        "        match: {expr: 'P.attr.region == R.attr.region'}\n"
    )
    assert project_of(page) == tmp_path
    refused = list(findings(tmp_path))
    assert len(refused) == 1
    assert refused[0]["code"] == "report.preview.attributes"
