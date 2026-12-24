"""apps/<name>.yml: mb check refuses every wrong declaration with its own code, the
value and what would pass, and leaves a project without apps alone."""

import copy
import json
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml

from metrics_book.checks.apps import app_file_findings, main
from metrics_book.checks.registry import checks_for
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, load_project
from metrics_book.project.app_files import folded

APP: dict[str, Any] = {
    "label": "Purchasing",
    "description": "Order from suppliers and follow what is on its way.",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "service_account": "purchasing_backend",
    "permissions": {
        "see_orders": {"label": "See purchase orders", "roles": ["viewer"]},
        "edit_orders": {
            "label": "Create and change purchase orders",
            "roles": ["finance"],
            "writes": True,
        },
        "see_cost": {
            "label": "See what suppliers charge",
            "roles": ["finance"],
            "sensitive": True,
        },
    },
    "attributes": ["markets"],
    "screens": {
        "orders": {
            "label": "Purchase orders",
            "path": "/orders",
            "icon": "shopping-cart",
            "permission": "see_orders",
        }
    },
    "opens": {
        "order": {"path": "/orders/{key}", "permission": "see_orders"},
        "new_order": {
            "path": "/orders/new?sku={key}",
            "entity": "products.product_sku",
            "permission": "edit_orders",
        },
    },
    "operations": {
        "approve_order": {
            "path": "/metrics-book/operations/approve_order",
            "object": "purchase_order",
            "permission": "edit_orders",
        }
    },
    "actions": ["add_note"],
    "records": ["product_note"],
    "links": ["products/[product]"],
    "reads": {
        "stock": {
            "permission": "see_orders",
            "rows": "products.product_sku",
            "metrics": ["stock_on_hand"],
            "filters": ["products.category"],
        }
    },
    "provides": {
        "on_order": {
            "path": "/metrics-book/provides/on_order",
            "by": "products.product_sku",
            "permission": "see_orders",
            "columns": {
                "units": {"type": "integer", "label": "On order", "unit": "units"}
            },
        }
    },
    "views": {
        "timeline": {
            "path": "/views/timeline?sku={key}",
            "entity": "products.product_sku",
            "permission": "see_orders",
            "takes": ["period"],
        }
    },
    "feeds": {
        "purchase_orders": {
            "path": "/metrics-book/feeds/purchase_orders",
            "key": "order_id",
            "columns": {
                "order_id": {"type": "text", "description": "The order's number."},
                "buyer_email": {
                    "type": "text",
                    "description": "Who placed it.",
                    "policy_tags": ["pii"],
                },
                "total": {"type": "decimal", "description": "Its total."},
            },
        }
    },
    "work": {"order_to_approve": {"label": "Orders to approve", "screen": "orders"}},
}
ACCOUNT = {
    "name": "purchasing_backend",
    "owner": "supply@example.com",
    "roles": ["app_backend"],
    "attributes": {},
    "credential_kinds": ["api_key"],
    "max_key_age_days": 90,
}
NOTE = {
    "entity": "products.product_sku",
    "key": "products.product_sku",
    "fields": [],
    "edit": "own",
}


def write(root: Path, relative: str, document: object) -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(document, sort_keys=False))


@pytest.fixture
def root(tmp_path: Path) -> Path:
    """A project with everything the app above names, and no app yet."""
    root = testkit.project(tmp_path / "project", "apps_test", own_repository=True)
    (root / "semantic/models/products.aml").write_text(
        "Model products { "
        "dimension product_sku { type: 'text' primary_key: true } "
        "dimension product { type: 'text' } "
        "dimension category { type: 'text' } "
        "@tag('policy:pii') dimension supplier_email { type: 'text' } }\n"
        "Model suppliers { dimension region { type: 'text' } }\n"
        "Dataset stock { models: [products] "
        "metric stock_on_hand { type: 'number' } }"
    )
    write(root, "pages/products/[product].yml", {"page": "Product", "sections": []})
    write(root, "records/product_note.yml", NOTE)
    write(
        root,
        "actions/add_note.yml",
        {
            "label": "Add note",
            "entity": "products.product_sku",
            "fields": [],
            "target": {"records": "product_note"},
            "roles": ["finance"],
        },
    )
    write(root, "access/service_accounts.yml", [ACCOUNT])
    write(
        root,
        "access/policy_tags.yml",
        {
            "tags": {
                "pii": {
                    "description": "Points to a person.",
                    "applies_when": "The column names or reaches one person.",
                    "examples": ["email"],
                    "mask": "sha256",
                    "aggregates": "count_only",
                }
            }
        },
    )
    write(
        root,
        "secrets.yml",
        [
            {
                "name": "SOURCES__PURCHASING__TOKEN",
                "used_by": ["jobs"],
                "description": "Reads the feeds of the purchasing app",
                "required": True,
                "rotate_days": 180,
            }
        ],
    )
    git(root, "add", "-A")
    git(root, "commit", "-qm", "Start without an app")
    protect(root)
    git(root, "checkout", "-q", "-b", "change")
    return root


def git(root: Path, *arguments: str) -> None:
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            *arguments,
        ],
        cwd=root,
        check=True,
        capture_output=True,
    )


def protect(root: Path) -> None:
    """HEAD becomes the branch reviews merge into, as fetched from origin."""
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")


def declare(root: Path, app: object = APP, name: str = "purchasing") -> None:
    write(root, f"apps/{name}.yml", app)


def changed(change: Callable[[dict[str, Any]], object]) -> dict[str, Any]:
    app = copy.deepcopy(APP)
    change(app)
    return app


def found(root: Path) -> list[tuple[object, object, object]]:
    return [(f["code"], f["field"], f["value"]) for f in app_file_findings(root)]


def test_a_full_declaration_passes_the_check_the_loader_and_the_build(
    root: Path,
) -> None:
    declare(root)
    write(
        root,
        "shell.yml",
        {
            "groups": [
                {
                    "name": "Supply",
                    "pages": [
                        {"app": "purchasing"},
                        {"app": "purchasing", "screen": "orders"},
                        {"app": "goals"},
                    ],
                }
            ]
        },
    )

    assert app_file_findings(root) == []
    load_project(root)
    [app] = json.loads(page_catalog_json(root))["apps"]
    # As written, but for a read's metrics, which carry their datasets.
    stock = APP["reads"]["stock"]
    assert app == {
        "name": "purchasing",
        **APP,
        "reads": {
            "stock": {
                **stock,
                "metrics": [{"metric": "stock_on_hand", "dataset": "stock"}],
            }
        },
    }


def test_a_project_without_apps_is_not_checked_and_compiles_as_before(
    root: Path,
) -> None:
    before = page_catalog_json(root)
    assert "apps" not in json.loads(before)
    assert "app_files" not in {
        check.name for check in checks_for([root / "stack.yml"], all=False)
    }
    (root / "apps").mkdir()
    (root / "apps/.gitkeep").touch()
    (root / "handlers").mkdir()
    (root / ".github/CODEOWNERS").write_text("/access/ @example/data\n")

    assert app_file_findings(root) == []
    assert page_catalog_json(root) == before


def set_at(*path: str, value: object) -> dict[str, Any]:
    def change(app: dict[str, Any]) -> None:
        for key in path[:-1]:
            app = app[key]
        app[path[-1]] = value

    return changed(change)


@pytest.mark.parametrize(
    ("app", "code", "field", "value", "suggestion"),
    [
        (
            set_at("contract", value="trial-2"),
            codes.APPS_CONTRACT_NEWER,
            "contract",
            "trial-2",
            "Use contract: trial-1",
        ),
        (
            set_at("origin", value="http://purchasing.example.com"),
            codes.APPS_ORIGIN_NOT_HTTPS,
            "origin",
            "http://purchasing.example.com",
            "https://purchasing.example.com",
        ),
        (
            set_at("origin", value="https://purchasing.example.com/app"),
            codes.APPS_ORIGIN_NOT_BARE,
            "origin",
            "https://purchasing.example.com/app",
            "https://purchasing.example.com",
        ),
        (
            set_at("origin", value="https://buyer:word@purchasing.example.com"),
            codes.APPS_ORIGIN_NOT_BARE,
            "origin",
            "https://<login>@purchasing.example.com",
            "https://purchasing.example.com",
        ),
        (
            set_at("origin", value="https://*.example.com"),
            codes.APPS_ORIGIN_INVALID,
            "origin",
            "https://*.example.com",
            "https://purchasing.example.com",
        ),
        (
            set_at("origin", value="https://purchasing.internal"),
            codes.APPS_ORIGIN_INVALID,
            "origin",
            "https://purchasing.internal",
            "https://purchasing.example.com",
        ),
        (
            set_at("origin", value="https://purchasing.example.com:8443"),
            codes.APPS_ORIGIN_INVALID,
            "origin",
            "https://purchasing.example.com:8443",
            "https://purchasing.example.com",
        ),
        (
            set_at("service_account", value="purchasing_backen"),
            codes.APPS_UNKNOWN_SERVICE_ACCOUNT,
            "service_account",
            "purchasing_backen",
            "purchasing_backend",
        ),
        *(
            (
                set_at(section, name, "permission", value="see_order"),
                codes.APPS_UNKNOWN_PERMISSION,
                f"{section}.{name}.permission",
                "see_order",
                "see_orders",
            )
            for section, name in (
                ("screens", "orders"),
                ("opens", "order"),
                ("operations", "approve_order"),
                ("reads", "stock"),
                ("provides", "on_order"),
                ("views", "timeline"),
            )
        ),
        (
            set_at("operations", "approve_order", "permission", value="see_orders"),
            codes.APPS_WRITE_WITHOUT_MARK,
            "operations.approve_order.permission",
            "see_orders",
            "Add writes: true to permissions.see_orders",
        ),
        (
            set_at("permissions", "see_cost", "roles", value=["finance", "viewer"]),
            codes.APPS_SENSITIVE_FOR_EVERYONE,
            "permissions.see_cost.roles",
            "viewer",
            "roles: [finance]",
        ),
        (
            set_at("actions", value=["add_not"]),
            codes.APPS_UNKNOWN_ACTION,
            "actions[0]",
            "add_not",
            "add_note",
        ),
        (
            set_at("records", value=["product_notes"]),
            codes.APPS_UNKNOWN_RECORD_TYPE,
            "records[0]",
            "product_notes",
            "product_note",
        ),
        (
            set_at("links", value=["products/product"]),
            codes.APPS_UNKNOWN_PAGE,
            "links[0]",
            "products/product",
            "products/[product]",
        ),
        (
            set_at("work", "order_to_approve", "screen", value="order"),
            codes.APPS_UNKNOWN_SCREEN,
            "work.order_to_approve.screen",
            "order",
            "orders",
        ),
        (
            set_at("screens", "orders", "icon", value="shoping-cart"),
            codes.PAGES_UNKNOWN_ICON,
            "screens.orders.icon",
            "shoping-cart",
            "shopping-cart",
        ),
        (
            set_at("reads", "stock", "metrics", value=["stock_on_hands"]),
            codes.APPS_UNKNOWN_METRIC,
            "reads.stock.metrics[0]",
            "stock_on_hands",
            "stock_on_hand",
        ),
        (
            set_at("reads", "stock", "filters", value=["products.categori"]),
            codes.APPS_UNKNOWN_DIMENSION,
            "reads.stock.filters[0]",
            "products.categori",
            "products.category",
        ),
        (
            set_at("reads", "stock", "rows", value="suppliers.region"),
            codes.APPS_UNKNOWN_DIMENSION,
            "reads.stock.rows",
            "suppliers.region",
            "a model in stock",
        ),
        (
            set_at("reads", "stock", "filters", value=["suppliers.region"]),
            codes.APPS_UNKNOWN_DIMENSION,
            "reads.stock.filters[0]",
            "suppliers.region",
            "a model in stock",
        ),
        (
            set_at(
                "reads",
                "stock",
                "metrics",
                value=["stock_on_hand", "stock.stock_on_hand"],
            ),
            codes.APPS_NAME_REPEATED,
            "reads.stock.metrics[1]",
            "stock.stock_on_hand",
            "a read of its own",
        ),
        (
            set_at("provides", "on_order", "by", value="products.sku"),
            codes.APPS_UNKNOWN_DIMENSION,
            "provides.on_order.by",
            "products.sku",
            "products.",
        ),
        *(
            (
                set_at(section, name, "entity", value="products.category"),
                codes.APPS_OPEN_NOT_ENTITY_KEY,
                f"{section}.{name}.entity",
                "products.category",
                "products.product_sku",
            )
            for section, name in (
                ("opens", "new_order"),
                ("views", "timeline"),
                ("operations", "approve_order"),
            )
        ),
        (
            set_at("provides", "on_order", "by", value="products.supplier_email"),
            codes.APPS_MASKED_FILTER,
            "provides.on_order.by",
            "products.supplier_email",
            "unmask: [pii]",
        ),
        (
            set_at("reads", "stock", "rows", value="products.supplier_email"),
            codes.APPS_MASKED_FILTER,
            "reads.stock.rows",
            "products.supplier_email",
            "unmask: [pii]",
        ),
        (
            set_at("reads", "stock", "filters", value=["products.supplier_email"]),
            codes.APPS_MASKED_FILTER,
            "reads.stock.filters[0]",
            "products.supplier_email",
            "unmask: [pii]",
        ),
        (
            set_at("reads", "stock", "unmask", value=["pi"]),
            codes.APPS_UNKNOWN_POLICY_TAG,
            "reads.stock.unmask[0]",
            "pi",
            "pii",
        ),
        (
            set_at("feeds", "purchase_orders", "key", value="order"),
            codes.APPS_UNKNOWN_COLUMN,
            "feeds.purchase_orders.key",
            "order",
            "order_id",
        ),
        (
            set_at(
                "feeds",
                "purchase_orders",
                "columns",
                "buyer_email",
                value={"type": "text", "description": "Who placed it."},
            ),
            codes.APPS_FEED_UNTAGGED_PERSONAL,
            "feeds.purchase_orders.columns.buyer_email",
            "buyer_email",
            "policy_tags: [pii]",
        ),
    ],
)
def test_a_wrong_declaration_is_refused_by_the_check_and_the_build(
    root: Path,
    app: dict[str, Any],
    code: str,
    field: str,
    value: str,
    suggestion: str,
) -> None:
    declare(root, app)

    [finding] = app_file_findings(root)
    assert (finding["code"], finding["field"], finding["value"]) == (code, field, value)
    assert suggestion in str(finding["suggestion"])
    assert finding["rule"]
    assert "severity" not in finding
    assert int(str(finding["line"])) > 0 and str(finding["file"]).endswith(
        "apps/purchasing.yml"
    )
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(root)
    assert [each.code for each in refused.value.refusals] == [code]


def own_policy(
    root: Path,
    name: str = "own_desk",
    *,
    condition: str = 'P.attr.desk == "north"',
    version: str | None = None,
    answers: tuple[str, ...] = ("EFFECT_ALLOW", "EFFECT_DENY"),
) -> None:
    """A permission's own policy, and a suite that expects these answers of it."""
    write(
        root,
        f"access/policies/actions/{name}.yaml",
        {
            "apiVersion": "api.cerbos.dev/v1",
            "resourcePolicy": {
                "resource": "action",
                "version": version or name,
                "rules": [
                    {
                        "actions": ["submit"],
                        "effect": "EFFECT_ALLOW",
                        "roles": ["*"],
                        "condition": {"match": {"expr": condition}},
                    }
                ],
            },
        },
    )
    cases = {f"case_{index}": answer for index, answer in enumerate(answers)}
    write(
        root,
        f"access/tests/{name}_test.yaml",
        {
            "name": "Desk",
            "principals": {
                "person": {
                    "id": "person",
                    "roles": ["buyer"],
                    "attr": {"principal_kind": "person", "desk": "north"},
                }
            },
            "resources": {
                case: {"kind": "action", "id": case, "policyVersion": name}
                for case in cases
            },
            "tests": [
                {
                    "name": "Each answer",
                    "input": {
                        "principals": ["person"],
                        "resources": list(cases),
                        "actions": ["submit"],
                    },
                    "expected": [
                        {
                            "principal": "person",
                            "resource": case,
                            "actions": {"submit": answer},
                        }
                        for case, answer in cases.items()
                    ],
                }
            ],
        },
    )


def narrowed(policy: str) -> dict[str, Any]:
    return set_at("permissions", "see_orders", "policy", value=policy)


def test_a_permission_with_a_policy_of_its_own_passes_and_is_compiled(
    root: Path,
) -> None:
    own_policy(root)
    declare(root, narrowed("own_desk"))

    assert app_file_findings(root) == []
    [app] = json.loads(page_catalog_json(root))["apps"]
    assert app["permissions"]["see_orders"]["policy"] == "own_desk"


@pytest.mark.parametrize(
    ("policy", "written", "code", "suggestion"),
    [
        (
            "own_desk",
            None,
            codes.APPS_UNKNOWN_POLICY,
            "mb access policies new own_desk",
        ),
        ("own_dsk", {}, codes.APPS_UNKNOWN_POLICY, "own_desk"),
        ("own_desk", {"version": "other"}, codes.APPS_POLICY_INVALID, "version"),
        (
            "own_desk",
            {"condition": 'R.attr.row.status == "open"'},
            codes.APPS_POLICY_INVALID,
            "P.roles",
        ),
        (
            "own_desk",
            {"condition": 'R.attr.name == "see_orders"'},
            codes.APPS_POLICY_INVALID,
            "R.attr.app",
        ),
        (
            "own_desk",
            {"condition": 'P.attr.email == "buyer@example.com"'},
            codes.APPS_POLICY_INVALID,
            "P.id",
        ),
        (
            "own_desk",
            {"answers": ("EFFECT_ALLOW",)},
            codes.APPS_POLICY_UNTESTED,
            "policyVersion: own_desk",
        ),
        (
            "own_desk",
            {"answers": ("EFFECT_DENY",)},
            codes.APPS_POLICY_UNTESTED,
            "submit",
        ),
    ],
)
def test_a_permission_policy_that_cannot_decide_is_refused(
    root: Path,
    policy: str,
    written: dict[str, Any] | None,
    code: str,
    suggestion: str,
) -> None:
    if written is not None:
        own_policy(root, **written)
    declare(root, narrowed(policy))

    [finding] = app_file_findings(root)
    assert (finding["code"], finding["field"], finding["value"]) == (
        code,
        "permissions.see_orders.policy",
        policy,
    )
    assert suggestion in str(finding["suggestion"])
    assert "severity" not in finding
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(root)
    assert [each.code for each in refused.value.refusals] == [code]


@pytest.mark.parametrize(
    "policy", ["default", "Own Desk", "own_desk_test", "actions/own_desk.yaml"]
)
def test_a_permission_policy_named_wrongly_is_refused(root: Path, policy: str) -> None:
    declare(root, narrowed(policy))

    [finding] = app_file_findings(root)
    assert finding["code"] == codes.APPS_INVALID
    assert finding["suggestion"]


def test_a_tagged_column_passes_with_unmask_and_an_empty_tag_list_passes(
    root: Path,
) -> None:
    def change(app: dict[str, Any]) -> None:
        app["reads"]["stock"] |= {"rows": "products.supplier_email", "unmask": ["pii"]}
        app["feeds"]["purchase_orders"]["columns"]["product_name"] = {
            "type": "text",
            "description": "What was ordered.",
            "policy_tags": [],
        }

    declare(root, changed(change))

    assert app_file_findings(root) == []


@pytest.mark.parametrize("roles", [None, []])
def test_a_permission_without_roles_warns_and_compiles_as_nobody(
    root: Path, roles: list[str] | None
) -> None:
    def change(app: dict[str, Any]) -> None:
        app["permissions"]["configure"] = {
            "label": "Change the settings",
            **({} if roles is None else {"roles": roles}),
        }
        app["screens"]["settings"] = {
            "label": "Settings",
            "path": "/settings",
            "permission": "configure",
        }

    declare(root, changed(change))

    findings = app_file_findings(root)
    assert [(f["code"], f["severity"]) for f in findings] == [
        (codes.APPS_PERMISSION_UNHELD, "warning"),
        (codes.APPS_SCREEN_UNREACHABLE, "warning"),
    ]
    assert main(["--app-files", str(root / "stack.yml")]) == 0
    [app] = json.loads(page_catalog_json(root))["apps"]
    assert app["permissions"]["configure"]["roles"] == []


def test_a_role_that_reads_like_a_used_one_warns_and_a_new_one_passes(
    root: Path,
) -> None:
    declare(
        root,
        set_at("permissions", "see_cost", "roles", value=["finnance", "night_shift"]),
    )

    [finding] = app_file_findings(root)
    assert finding["code"] == codes.APPS_UNKNOWN_ROLE
    assert finding["value"] == "finnance"
    assert finding["suggestion"] == "finance"
    assert finding["severity"] == "warning"


@pytest.mark.parametrize(
    "app",
    [
        set_at("permissions", "see_orders", "roles", value="viewer"),
        # Not a file's name: every action shares the one, a suite has the other.
        set_at("permissions", "see_orders", "policy", value="default"),
        set_at("permissions", "see_orders", "policy", value="own_test"),
        set_at("permissions", value={}),
        set_at("screens", value={}),
        set_at("surprise", value=1),
        set_at("contract", value="latest"),
        set_at("owner", value="supply"),
        *(
            set_at("screens", "orders", "path", value=path)
            for path in (
                "orders",
                "//evil.example.com",
                "/a//b",
                "/../admin",
                "/a/..",
                "/a/./b",
                "/a\\b",
                "/%2e%2e/admin",
                "/orders?x=1",
                "/orders/{key}",
                "/orders\n",
            )
        ),
        *(
            set_at("opens", "order", "path", value=path)
            for path in ("/../{key}", "//{key}", "/orders/{sku}", "/a?x={key}#y")
        ),
        set_at("feeds", "purchase_orders", "columns", "total", "type", value="float"),
    ],
)
def test_a_file_that_breaks_the_schema_is_refused_everywhere(
    root: Path, app: dict[str, Any]
) -> None:
    declare(root, app)

    assert {code for code, _, _ in found(root)} == {codes.APPS_INVALID}
    with pytest.raises(ProjectError):
        load_project(root)
    with pytest.raises(ProjectError):
        page_catalog_json(root)


@pytest.mark.parametrize("missing", ["label", "owner", "contract", "origin"])
def test_the_required_keys_are_required(root: Path, missing: str) -> None:
    declare(root, changed(lambda app: app.pop(missing)))

    [(code, _, _)] = found(root)
    assert code == codes.APPS_INVALID


@pytest.mark.parametrize(
    ("name", "holder"),
    [
        ("goals", None),
        ("records", None),
        ("portal", "frontend"),
        ("shop_api", "connection"),
        ("web_shop", "pipeline"),
    ],
)
def test_a_name_something_else_holds_is_refused(
    root: Path, name: str, holder: str | None
) -> None:
    if holder == "frontend":
        write(
            root,
            "access/apps.yml",
            {
                "apps": [
                    {
                        "name": name,
                        "redirect_uris": ["https://portal.example.com/callback"],
                        "scopes": ["metrics:read"],
                    }
                ]
            },
        )
    elif holder == "connection":
        write(root, f"connections/{name}.yml", {})
    elif holder == "pipeline":
        # Compared as secrets are named, so the case and the separator do not matter.
        (root / "pipelines/Web-Shop").mkdir()
        (root / "pipelines/Web-Shop/__init__.py").touch()
    app = changed(lambda app: app.pop("feeds"))
    declare(root, app, name)

    [(code, field, value)] = found(root)
    assert (code, field, value) == (codes.APPS_NAME_TAKEN, "name", name)


@pytest.mark.parametrize(
    ("link", "code", "field", "value", "suggestion"),
    [
        (
            {"app": "supplier", "opens": "supplier"},
            codes.APPS_UNKNOWN_APP,
            "links[0].app",
            "supplier",
            "suppliers",
        ),
        (
            {"app": "purchasing", "opens": "order"},
            codes.APPS_UNKNOWN_APP,
            "links[0].app",
            "purchasing",
            "suppliers",
        ),
        (
            {"app": "suppliers", "opens": "supplie"},
            codes.APPS_UNKNOWN_OPEN,
            "links[0].opens",
            "supplie",
            "supplier",
        ),
    ],
)
def test_a_link_to_an_app_or_entry_that_is_not_there_is_refused(
    root: Path,
    link: dict[str, str],
    code: str,
    field: str,
    value: str,
    suggestion: str,
) -> None:
    other = {
        "label": "Suppliers",
        "owner": "ops@example.com",
        "contract": "trial-1",
        "origin": "https://suppliers.example.com",
        "permissions": {"see": {"label": "See suppliers", "roles": ["finance"]}},
        "screens": {"all": {"label": "All", "path": "/all", "permission": "see"}},
        "opens": {"supplier": {"path": "/suppliers/{key}", "permission": "see"}},
    }
    declare(root, other, "suppliers")
    declare(root, changed(lambda app: app.update(links=[link])))

    [finding] = app_file_findings(root)
    assert (finding["code"], finding["field"], finding["value"]) == (code, field, value)
    assert suggestion in str(finding["suggestion"])

    listed = {"app": "suppliers", "opens": "supplier"}
    declare(root, changed(lambda app: app.update(links=[listed])))
    assert found(root) == []
    assert page_catalog_json(root)


def test_names_fold_as_secret_names_do() -> None:
    assert folded("web-shop") == folded("Web_Shop") == folded("web.shop") == "WEB_SHOP"
    assert folded("webshop") != folded("web_shop")


def test_two_apps_share_no_origin_and_no_service_account(root: Path) -> None:
    declare(root)
    declare(root, changed(lambda app: app.pop("feeds")), "receiving")

    assert found(root) == [
        (
            codes.APPS_ORIGIN_SHARED,
            "origin",
            "https://purchasing.example.com",
        ),
        (
            codes.APPS_SERVICE_ACCOUNT_SHARED,
            "service_account",
            "purchasing_backend",
        ),
    ]


@pytest.mark.parametrize("key", ["origins", "redirect_uris"])
def test_an_app_and_a_frontend_never_share_an_origin(root: Path, key: str) -> None:
    frontend = {
        "name": "portal",
        "redirect_uris": ["https://portal.example.com/callback"],
        "origins": ["https://portal.example.com"],
        "scopes": ["metrics:read"],
    }
    path = "/callback" if key == "redirect_uris" else ""
    write(root, "access/apps.yml", {"apps": [frontend]})
    declare(root)
    assert found(root) == []
    frontend[key] = [f"https://purchasing.example.com{path}"]
    write(root, "access/apps.yml", {"apps": [frontend]})

    assert found(root) == [
        (codes.APPS_ORIGIN_SHARED, "origin", "https://purchasing.example.com")
    ]


@pytest.mark.parametrize(
    ("shell", "runs"),
    [
        ("groups:\n  - name: Supply\n    pages: [{app: purchasing}]\n", True),
        ("groups:\n  - name: Supply\n    pages: [{'app' : purchasing}]\n", True),
        ("groups:\n  - name: Supply\n    pages: [{app: goals}]\n", False),
        ("groups:\n  - name: 'app: purchasing'\n    pages: [sales]\n", False),
        ("# app: purchasing\ngroups: []\n", False),
        ("groups: [", False),
    ],
)
def test_only_a_group_that_lists_an_app_starts_the_check(
    root: Path, shell: str, runs: bool
) -> None:
    (root / "shell.yml").write_text(shell)
    names = {check.name for check in checks_for([root / "stack.yml"], all=False)}
    assert ("app_files" in names) is runs


def test_a_feed_without_its_secret_is_refused(root: Path) -> None:
    write(root, "secrets.yml", [])
    declare(root)

    assert found(root) == [
        (codes.APPS_SECRET_MISSING, "feeds", "SOURCES__PURCHASING__TOKEN")
    ]


@pytest.mark.parametrize(
    ("entry", "code", "value", "suggestion"),
    [
        ({"app": "purchasin"}, codes.APPS_UNKNOWN_APP, "purchasin", "purchasing"),
        (
            {"app": "purchasing", "screen": "order"},
            codes.APPS_UNKNOWN_SCREEN,
            "order",
            "orders",
        ),
    ],
)
def test_the_shell_names_an_app_and_a_screen_that_exist(
    root: Path, entry: dict[str, str], code: str, value: str, suggestion: str
) -> None:
    declare(root)
    write(root, "shell.yml", {"groups": [{"name": "Supply", "pages": [entry]}]})

    [finding] = app_file_findings(root)
    assert (finding["code"], finding["value"]) == (code, value)
    assert finding["suggestion"] == suggestion
    assert str(finding["file"]).endswith("shell.yml")
    with pytest.raises(RefusalError):
        page_catalog_json(root)


@pytest.mark.parametrize(
    ("folder", "file"), [("apps", "purchasing.yml"), ("handlers", "publish.py")]
)
@pytest.mark.parametrize(
    "owners",
    [
        "/access/ @example/data\n",
        "* @example/data\n/{folder}/\n",
    ],
)
def test_a_folder_with_files_needs_an_owner(
    root: Path, folder: str, file: str, owners: str
) -> None:
    (root / ".github/CODEOWNERS").write_text(owners.format(folder=folder))
    if folder == "apps":
        declare(root)
    else:
        (root / folder).mkdir()
        (root / folder / file).write_text("def run(action):\n    return None\n")

    [finding] = app_file_findings(root)
    assert finding["code"] == codes.APPS_OWNER_MISSING
    assert finding["value"] == f"/{folder}/"
    assert "@example/data" in str(finding["suggestion"])
    assert "app_files" in {
        check.name for check in checks_for([root / "stack.yml"], all=False)
    }


def test_a_project_without_the_policies_is_told_to_sync_them(root: Path) -> None:
    for name in ("app", "app_permission", "app_service"):
        (root / f"access/policies/{name}.yaml").unlink()
    assert app_file_findings(root) == []
    declare(root)

    findings = app_file_findings(root)
    assert {f["code"] for f in findings} == {codes.APPS_POLICIES_OUTDATED}
    assert {f["value"] for f in findings} == {
        "app.yaml",
        "app_permission.yaml",
        "app_service.yaml",
    }
    assert all("mb access policies sync" in str(f["suggestion"]) for f in findings)


def test_a_feed_column_keeps_the_type_it_has_on_the_base_branch(root: Path) -> None:
    git(root, "checkout", "-q", "-B", "main")
    declare(root)
    git(root, "add", "-A")
    git(root, "commit", "-qm", "Declare the app")
    protect(root)
    git(root, "checkout", "-q", "-B", "change")
    declare(
        root,
        set_at("feeds", "purchase_orders", "columns", "total", "type", value="integer"),
    )

    [finding] = app_file_findings(root)
    assert finding["code"] == codes.APPS_FEED_TYPE_CHANGED
    assert finding["field"] == "feeds.purchase_orders.columns.total.type"
    assert finding["value"] == "integer"
    assert "total_integer" in str(finding["suggestion"])


def test_yaml_that_does_not_read_fails_the_check(root: Path) -> None:
    (root / "apps").mkdir()
    (root / "apps/purchasing.yml").write_text("label: [")

    assert codes.APPS_INVALID in {code for code, _, _ in found(root)}
    assert main(["--app-files", str(root / "stack.yml")]) == 1


def test_an_app_named_against_the_rule_fails_the_check(root: Path) -> None:
    declare(root, APP, "Purchasing")

    assert codes.APPS_INVALID in {code for code, _, _ in found(root)}
    with pytest.raises(ProjectError):
        load_project(root)


PROTECTED = "/.github/ @example/data\n/access/ @example/data @example/ops\n"


@pytest.fixture
def review(root: Path) -> Callable[[str], None]:
    """Commit this CODEOWNERS on origin's default branch, then start a change."""

    def start(owners: str) -> None:
        git(root, "checkout", "-q", "-B", "main")
        (root / ".github/CODEOWNERS").write_text(owners)
        git(root, "add", "-A")
        git(root, "commit", "-qm", "Set the owners")
        protect(root)
        git(root, "checkout", "-q", "-B", "change")

    return start


def own(root: Path, *owners: str) -> None:
    path = root / ".github/CODEOWNERS"
    path.write_text(path.read_text() + "".join(f"{line}\n" for line in owners))


def unreviewed(root: Path, base: str | None = None) -> list[tuple[object, object]]:
    return [(each["code"], each["value"]) for each in app_file_findings(root, base)]


def test_a_new_app_cannot_name_its_own_reviewer(
    root: Path, review: Callable[[str], None]
) -> None:
    review(PROTECTED)
    declare(root)
    own(root, "/apps/ @example/author")
    expected = [(codes.APPS_OWNER_UNREVIEWED, "/apps/")]
    assert unreviewed(root) == expected
    # A named owner beside a stranger is still a way around review.
    own(root, "/apps/ @example/data @example/author")
    assert unreviewed(root) == expected
    git(root, "add", "-A")
    git(root, "commit", "-qm", "Add an app and own it")
    assert unreviewed(root) == expected
    assert unreviewed(root, "main") == expected
    own(root, "/apps/ @example/ops")
    assert unreviewed(root) == []


def test_a_branch_behind_its_base_is_still_judged(
    root: Path, review: Callable[[str], None]
) -> None:
    review(PROTECTED)
    git(root, "checkout", "-q", "main")
    git(root, "commit", "-q", "--allow-empty", "-m", "Move on")
    protect(root)
    git(root, "checkout", "-q", "change")
    declare(root)
    own(root, "/apps/ @example/author")
    assert unreviewed(root) == [(codes.APPS_OWNER_UNREVIEWED, "/apps/")]


def test_an_owner_the_protected_branch_dropped_owns_no_new_app(
    root: Path, review: Callable[[str], None]
) -> None:
    review(PROTECTED)
    git(root, "checkout", "-q", "main")
    (root / ".github/CODEOWNERS").write_text("/.github/ @example/data\n")
    git(root, "commit", "-qam", "Drop a team")
    protect(root)
    git(root, "checkout", "-q", "change")
    declare(root)
    # Still named where this branch started, and not where it will merge.
    own(root, "/apps/ @example/ops")
    [finding] = app_file_findings(root)
    assert (finding["code"], finding["value"]) == (
        codes.APPS_OWNER_UNREVIEWED,
        "/apps/",
    )
    assert "severity" not in finding
    assert "already names" in str(finding["rule"])


def test_a_new_app_starts_from_the_protected_branch_as_it_is(
    root: Path, review: Callable[[str], None]
) -> None:
    review(PROTECTED)
    git(root, "checkout", "-q", "main")
    git(root, "commit", "-q", "--allow-empty", "-m", "Move on")
    protect(root)
    git(root, "checkout", "-q", "change")
    declare(root)
    own(root, "/apps/ @example/data")
    [finding] = app_file_findings(root)
    assert (finding["code"], finding["value"]) == (
        codes.APPS_OWNER_UNREVIEWED,
        "/apps/",
    )
    assert "severity" not in finding
    assert "Merge the protected branch" in str(finding["suggestion"])
    git(root, "merge", "-q", "main")
    assert app_file_findings(root) == []


def test_a_branch_behind_may_change_an_app_that_is_there(
    root: Path, review: Callable[[str], None]
) -> None:
    declare(root)
    review(PROTECTED + "/apps/ @example/supply\n")
    git(root, "checkout", "-q", "main")
    git(root, "commit", "-q", "--allow-empty", "-m", "Move on")
    protect(root)
    git(root, "checkout", "-q", "change")
    declare(root, changed(lambda app: app.update(label="Buying")))
    assert app_file_findings(root) == []


@pytest.mark.parametrize("place", ["base", "moved"])
def test_the_codeowners_file_needs_an_owner_before_a_new_app(
    root: Path, review: Callable[[str], None], place: str
) -> None:
    if place == "base":
        review("/access/ @example/data\n")
        own(root, "/apps/ @example/data")
        value = "/.github/CODEOWNERS"
    else:
        # A file of higher priority, in a place the protected branch leaves open.
        git(root, "checkout", "-q", "-B", "main")
        (root / "CODEOWNERS").write_text("/CODEOWNERS @example/data\n")
        git(root, "rm", "-qf", "--cached", ".github/CODEOWNERS")
        (root / ".github/CODEOWNERS").unlink()
        git(root, "add", "-A")
        git(root, "commit", "-qm", "Own one file")
        protect(root)
        git(root, "checkout", "-q", "-B", "change")
        (root / ".github").mkdir(exist_ok=True)
        (root / ".github/CODEOWNERS").write_text("/apps/ @example/data\n")
        value = "/.github/CODEOWNERS"
    declare(root)
    assert unreviewed(root, "main") == [(codes.APPS_OWNER_UNREVIEWED, value)]


def test_a_folder_the_protected_branch_owns_takes_new_files(
    root: Path, review: Callable[[str], None]
) -> None:
    declare(root)
    review(PROTECTED + "/apps/ @example/supply\n")
    declare(root, changed(lambda app: app.update(label="Buying")))
    assert unreviewed(root) == []


def test_a_folder_that_was_there_without_an_owner_is_judged_as_new(
    root: Path, review: Callable[[str], None]
) -> None:
    declare(root)
    review(PROTECTED)
    own(root, "/apps/ @example/author")
    assert unreviewed(root) == [(codes.APPS_OWNER_UNREVIEWED, "/apps/")]


def test_a_base_without_codeowners_cannot_be_the_first_gate(
    root: Path, review: Callable[[str], None]
) -> None:
    review("")
    git(root, "checkout", "-q", "main")
    git(root, "rm", "-qf", ".github/CODEOWNERS")
    git(root, "commit", "-qm", "Drop the owners")
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(root, "checkout", "-q", "-B", "change")
    (root / ".github").mkdir(exist_ok=True)
    (root / ".github/CODEOWNERS").write_text("* @example/author\n")
    declare(root)
    assert unreviewed(root) == [(codes.CODEOWNERS_MISSING, "absent")]


@pytest.mark.parametrize("missing", ["no_origin_head", "named_like_the_base"])
def test_without_a_protected_base_the_check_says_it_cannot_tell(
    root: Path, missing: str
) -> None:
    if missing == "no_origin_head":
        git(root, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
    else:
        git(root, "checkout", "-q", "main")
    assert app_file_findings(root) == []
    own(root, "/apps/ @example/author")
    declare(root)
    [finding] = app_file_findings(root)
    assert finding["code"] == codes.APPS_OWNER_UNREVIEWED
    assert finding["severity"] == "warning"
    assert "--protected-base" in str(finding["suggestion"])
    assert main(["--app-files", str(root / "stack.yml")]) == 0
    # A base somebody names and the checkout lacks is never passed over.
    assert [code for code, _ in unreviewed(root, "missing")] == [
        codes.SYNC_REVIEW_UNVERIFIED
    ]


@pytest.mark.parametrize("folder", ["apps", "handlers"])
@pytest.mark.parametrize("below", ["", "/purchasing"])
def test_a_submodule_is_refused_with_or_without_an_owner(
    root: Path, folder: str, below: str
) -> None:
    (root / ".github/CODEOWNERS").write_text("/access/ @example/data\n")
    (root / folder / below.strip("/")).mkdir(parents=True)
    assert app_file_findings(root) == []
    commit = "1" * 40
    git(
        root,
        "update-index",
        "--add",
        "--cacheinfo",
        f"160000,{commit},{folder}{below}",
    )

    assert not [path for path in (root / folder).rglob("*") if path.is_file()]
    assert "app_files" in {
        check.name for check in checks_for([root / "stack.yml"], all=False)
    }
    refused = [(codes.APPS_OWNER_MISSING, f"a submodule in {folder}/")]
    assert unreviewed(root) == refused
    (root / ".github/CODEOWNERS").write_text("* @example/data\n")
    assert unreviewed(root) == refused


def test_a_project_below_the_repository_is_told_its_codeowners_is_not_read(
    root: Path,
) -> None:
    repository = root.parent
    (root / ".git").rename(root / ".git-before")
    git(repository, "init", "-q")
    assert app_file_findings(root) == []
    declare(root)
    [finding] = app_file_findings(root)
    assert finding["code"] == codes.APPS_OWNER_UNREVIEWED
    assert finding["value"] == "project/"
    assert finding["severity"] == "warning"
    assert "repository's own CODEOWNERS" in str(finding["suggestion"])


def test_guests_stand_only_in_the_public_demo(root: Path) -> None:
    opened = set_at("permissions", "see_orders", "guests", value=True)
    declare(root, opened)

    [finding] = app_file_findings(root)
    assert (finding["code"], finding["field"], finding["value"]) == (
        codes.APPS_GUESTS_CLOSED,
        "permissions.see_orders.guests",
        "true",
    )
    assert "access/anonymous.yml" in str(finding["rule"])
    assert "Remove guests: true" in str(finding["suggestion"])
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(root)
    assert [each.code for each in refused.value.refusals] == [codes.APPS_GUESTS_CLOSED]

    # Said as false it opens nothing, and no other word is one.
    declare(root, set_at("permissions", "see_orders", "guests", value=False))
    assert app_file_findings(root) == []
    declare(root, set_at("permissions", "see_orders", "guests", value="yes"))
    assert [f["code"] for f in app_file_findings(root)] != []
