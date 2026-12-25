"""Add a synthetic recipient to the existing disposable e2e deployment."""

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

import yaml
from docker_test_support import record_resource
from e2e_selection import REVERSE_ETL_SYNC_GROUPS
from e2e_support import (
    CORE_ROOT,
    MB,
    CommandError,
    E2eStack,
    api_startup_diagnostics,
    commit_project,
    docker_endpoint,
    e2e_name,
    run,
    running_stack,
)
from monitoring_timing import render_test_monitoring, use_test_monitoring
from testkit.names import checkout_id, label
from testkit.projects import IDENTITY

from metrics_book.definition_digest import definition_digest
from metrics_book.dev.images import core_images, project_images
from metrics_book.dev.monitoring import provision_previews
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.workspace import locate
from metrics_book.init.compose import project_compose
from metrics_book.project import load_project
from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book.secrets.provision import delivery_logins

DESCRIPTOR = AdapterDescriptor(
    "fixture",
    "a" * 40,
    "PUT",
    "/records/{key}",
    "Authorization",
    tuple(AdapterDescriptor.encodings.items()),
    "idempotent",
    "all_rows_or_raise",
)
OWNER = "* @owner\n"
# A row value of its own for the action that is decided on one: nothing else in the
# stack writes it, so a log that holds it holds the value of a row.
DECIDED_STATE = "state-7c1d94e06b52"
_DECIDED_ATTRIBUTES = {
    "name": "send_decided_task",
    "roles": ["admin"],
    "target_kind": "connection",
    "does": "update",
    "entity": "dim_sync_contacts.contact_id",
    "connection": "action_fixture",
    "row": {"decided_state": DECIDED_STATE},
}
# A policy of an action has a test that allows and one that refuses.
DECIDED_TASK_TEST = {
    "name": "Decided task",
    "principals": {
        "admin": {
            "id": "admin",
            "roles": ["admin"],
            "attr": {
                "principal_kind": "person",
                "email": "admin@metrics-book.test",
                "via": "browser",
                "asked_via": "browser",
            },
        }
    },
    "resources": {
        note: {
            "kind": "action",
            "id": "send_decided_task",
            "policyVersion": "decided_task",
            "attr": {**_DECIDED_ATTRIBUTES, "fields": {"note": note}},
        }
        for note in ("allowed", "refused")
    },
    "tests": [
        {
            "name": "Only another note is sent",
            "input": {
                "principals": ["admin"],
                "resources": ["allowed", "refused"],
                "actions": ["submit"],
            },
            "expected": [
                {
                    "principal": "admin",
                    "resource": "allowed",
                    "actions": {"submit": "EFFECT_ALLOW"},
                },
                {
                    "principal": "admin",
                    "resource": "refused",
                    "actions": {"submit": "EFFECT_DENY"},
                },
            ],
        }
    ],
}


def recipient_subnet(group: str, warehouse: str, offset: int) -> str:
    identity = hashlib.sha256(os.environ["MB_E2E_RUN_ID"].encode()).digest()
    index = ("reverse_etl_legacy", "reverse_etl_sync", *REVERSE_ETL_SYNC_GROUPS).index(
        group
    ) * 2 + (
        "duckdb",
        "postgres",
    ).index(warehouse)
    return f"11.{identity[0]}.{identity[1]}.{index * 32 + offset}/28"


def git(root: Path, *args: str) -> str:
    return run(["git", *args], cwd=root, env=IDENTITY).strip()


def prepare(
    root: Path,
    warehouse: str,
    *,
    tracked_lock: bool = False,
    group: str = "reverse_etl_sync",
) -> None:
    if not tracked_lock:
        (root / "transform/package-lock.yml").unlink()
        ignore = root / ".gitignore"
        ignore.write_text(ignore.read_text() + "\ntransform/package-lock.yml\n")
    fixture = root.parent / "recipient"
    fixture.mkdir()
    observations = fixture / "observations"
    observations.mkdir()
    for name, value in (
        ("replies.json", "{}"),
        ("mode", "ok"),
        ("expected_sync", "contacts"),
        ("events.json", "[]"),
        ("effects.json", "{}"),
        ("action_events.json", "[]"),
        ("action_mode", "ok"),
    ):
        target = (
            observations
            if name in {"events.json", "effects.json", "action_events.json"}
            else fixture
        )
        (target / name).write_text(value)
    shutil.copyfile(
        Path(__file__).with_name("reverse_etl_receiver.py"), fixture / "server.py"
    )
    run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=recipient.test",
            "-addext",
            "subjectAltName=DNS:recipient.test,DNS:api.github.com,"
            "DNS:private.test,DNS:alerts.recipient.test",
            "-keyout",
            str(fixture / "server_private.pem"),
            "-out",
            str(fixture / "certificate.pem"),
        ]
    )
    (fixture / "server_private.pem").chmod(0o600)
    for path in (".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"):
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(OWNER)
    pipeline = root / "pipelines/sample_ecommerce/__init__.py"
    pipeline.write_text(
        pipeline.read_text() + "\nimport os\n"
        "assert not any(n.startswith(('DESTINATION__', 'CONNECTION__')) "
        "for n in os.environ)\n"
    )
    models = root / "transform/models/marts"
    models.mkdir(parents=True, exist_ok=True)
    # The run id comes from a model of its own. A model whose SQL reads
    # env_var cannot be traced, so a pii column in it would flag every column
    # of fct_orders_base__orders it reads (policy_tags.upstream_untagged), and
    # every query naming one, previews included, would be refused.
    (models / "dim_sync_runs.sql").write_text("""
select cast('{{ env_var("MB_RUN_ID") }}' as text) as published_id
""")
    (models / "dim_sync_contacts.sql").write_text(
        """
select
    cast('contact-' || row_number() over (order by orders.order_id) as text)
        as contact_id,
    cast('1.2345' as decimal(18, 4)) as score,
    runs.published_id,
    cast('synthetic private note' as text) as private_note,
    cast('unmapped value' as text) as internal_id,
    cast('{decided_state}' as text) as decided_state
from {{ ref('fct_orders_base__orders') }} as orders
cross join {{ ref('dim_sync_runs') }} as runs
order by orders.order_id
limit 4
""".replace("{decided_state}", DECIDED_STATE)
    )
    columns = [
        ("contact_id", "text"),
        ("score", "decimal(18,4)"),
        ("published_id", "text"),
        ("private_note", "text"),
        ("internal_id", "text"),
        ("decided_state", "text"),
    ]
    (models / "marts.yml").write_text(
        yaml.safe_dump(
            {
                "version": 2,
                "models": [
                    {
                        "name": "dim_sync_contacts",
                        "meta": {"pii": False, "sensitivity": "internal"},
                        "config": {
                            "schema": "marts",
                            "materialized": "table",
                            "contract": {"enforced": True},
                        },
                        "columns": [
                            {
                                "name": name,
                                "data_type": scalar,
                                "meta": {"pii": name == "private_note"},
                                **(
                                    {"data_tests": ["unique", "not_null"]}
                                    if name == "contact_id"
                                    else {}
                                ),
                            }
                            for name, scalar in columns
                        ],
                    }
                ],
            }
        )
    )
    (root / "semantic/sync_contacts.aml").write_text("""Model dim_sync_contacts {
  type: 'table'
  label: 'Sync contacts'
  data_source_name: 'serve'
  table_name: '"marts"."dim_sync_contacts"'
  dimension contact_id {
    label: 'Contact ID'
    type: 'text'
    primary_key: true
    definition: @sql {{ #SOURCE.contact_id }};;
  }
  dimension score {
    label: 'Score'
    type: 'number'
    definition: @sql {{ #SOURCE.score }};;
  }
  dimension published_id {
    label: 'Published ID'
    type: 'text'
    definition: @sql {{ #SOURCE.published_id }};;
  }
  dimension private_note {
    label: 'Private note'
    type: 'text'
    definition: @sql {{ #SOURCE.private_note }};;
  }
  dimension decided_state {
    label: 'Decided state'
    type: 'text'
    definition: @sql {{ #SOURCE.decided_state }};;
  }
}
@tag('domain:sales')
Dataset sync_contacts {
  label: 'Sync contacts'
  data_source_name: 'serve'
  models: [dim_sync_contacts]
  relationships: []
}
""")
    # Seventeen rows read from a project model, as dim_sync_contacts does. A
    # table function such as generate_series is a relation outside the model's
    # depends_on, so the policy tag lineage step gives every column every tag
    # in the project and each data exit refuses it (policy_tags.lineage_untagged).
    (models / "dim_sync_payloads.sql").write_text(
        """
select
    cast('payload-' || row_number() over (order by orders.order_id) as text)
        as contact_id,
    repeat('x', 31744) as score,
    runs.published_id,
    cast('synthetic private note' as text) as private_note,
    cast('unmapped value' as text) as internal_id,
    cast('{decided_state}' as text) as decided_state
from {{ ref('fct_orders_base__orders') }} as orders
cross join {{ ref('dim_sync_runs') }} as runs
order by orders.order_id
limit 17
""".replace("{decided_state}", DECIDED_STATE)
    )
    schema = yaml.safe_load((models / "marts.yml").read_text())
    payload_model = json.loads(json.dumps(schema["models"][0]))
    payload_model["name"] = "dim_sync_payloads"
    payload_model["columns"][1]["data_type"] = "text"
    schema["models"].append(payload_model)
    run_model = json.loads(json.dumps(schema["models"][0]))
    run_model["name"] = "dim_sync_runs"
    run_model["columns"] = [
        column for column in run_model["columns"] if column["name"] == "published_id"
    ]
    schema["models"].append(run_model)
    (models / "marts.yml").write_text(yaml.safe_dump(schema))
    semantic = (root / "semantic/sync_contacts.aml").read_text()
    (root / "semantic/sync_payloads.aml").write_text(
        semantic.replace("sync_contacts", "sync_payloads").replace("'number'", "'text'")
    )
    receiver = root / ".metrics_book/state/dev/receiver.env"
    receiver.parent.mkdir(parents=True, exist_ok=True)
    receiver.write_text("ALERT_WEBHOOK_URL=https://alerts.recipient.test/alerts\n")
    receiver.chmod(0o600)
    compose_file = root / "compose.yml"
    compose = yaml.safe_load(compose_file.read_text())
    for name, offset, service in (
        ("review_fixture", 0, "api"),
        ("destination_fixture", 16, "jobs"),
    ):
        compose["networks"][name] = {
            "internal": True,
            "ipam": {
                "config": [{"subnet": recipient_subnet(group, warehouse, offset)}]
            },
        }
        compose["services"][service]["networks"].append(name)
    compose["services"]["api"]["volumes"].append(
        f"{fixture}/certificate.pem:/fixture-ca.pem:ro"
    )
    compose["services"]["api"]["environment"]["NODE_EXTRA_CA_CERTS"] = "/fixture-ca.pem"
    compose["services"]["jobs"]["extra_hosts"] = {"shared.test": "100.64.0.1"}
    compose["services"]["alertmanager"]["environment"]["SSL_CERT_FILE"] = (
        "/fixture-ca.pem"
    )
    compose["services"]["alertmanager"]["volumes"].append(
        f"{fixture}/certificate.pem:/fixture-ca.pem:ro"
    )
    compose["services"]["api"]["depends_on"]["reverse_etl_receiver"] = {
        "condition": "service_healthy"
    }
    compose["services"]["reverse_etl_receiver"] = {
        **compose["x-hardened"],
        "image": "${MB_JOBS_IMAGE}",
        "container_name": e2e_name(root.parent.name, warehouse, "recipient"),
        "entrypoint": ["python", "/fixture/server.py"],
        "user": f"{os.getuid()}:{os.getgid()}",
        "volumes": [f"{fixture}:/fixture:ro", f"{observations}:/observations"],
        "mem_limit": "96m",
        "cpus": "0.25",
        "pids_limit": 64,
        "networks": {
            "review_fixture": {"aliases": ["api.github.com"]},
            "destination_fixture": {"aliases": ["recipient.test"]},
            "monitoring_egress": {"aliases": ["alerts.recipient.test"]},
            "egress": {"aliases": ["private.test"]},
        },
        "healthcheck": {
            "test": [
                "CMD",
                "python",
                "-c",
                "import socket; socket.create_connection(('127.0.0.1',443)).close()",
            ],
            "interval": "2s",
        },
    }
    compose["services"]["phase_7_probe"] = {
        **compose["x-hardened"],
        "image": "${MB_JOBS_IMAGE}",
        "entrypoint": ["python", "-c", "import time; time.sleep(86400)"],
        "container_name": e2e_name(root.parent.name, warehouse, "monitor_probe"),
        "profiles": ["restarts_only"],
        "networks": ["monitoring"],
        "environment": {"VICTORIAMETRICS_PASSWORD": "${VICTORIAMETRICS_PASSWORD}"},
        "user": "1000:1000",
        "mem_limit": "96m",
        "cpus": "0.25",
        "pids_limit": 32,
        "healthcheck": {
            "test": ["CMD", "python", "-c", "import os; os.kill(1, 0)"],
            "interval": "5s",
        },
    }
    # Alert holds and notification waits are 5 s in this stack only; the
    # rules, receiver and sync observation cadence stay as shipped.
    use_test_monitoring(compose)
    compose_file.write_text(yaml.safe_dump(compose, sort_keys=False))
    render_test_monitoring(root)


def review_replies(root: Path, base: str, head: str, sha: str) -> dict[str, object]:
    # The external review host reports the actual committed tree, including
    # executable paths. Only the third-party approval response is synthetic.
    replies: dict[str, object] = {}

    def put(path: str, body: object) -> None:
        replies[path] = {"body": body}

    put("/branches/main", {"protected": True, "commit": {"sha": sha}})
    put("/rules/branches/main", [])
    put(
        "/branches/main/protection",
        {
            "enforce_admins": {"enabled": True},
            "allow_force_pushes": {"enabled": False},
            "allow_deletions": {"enabled": False},
            "required_status_checks": {"strict": True},
            "required_pull_request_reviews": {
                "require_code_owner_reviews": True,
                "dismiss_stale_reviews": True,
                "required_approving_review_count": 1,
                "bypass_pull_request_allowances": {
                    "users": [],
                    "teams": [],
                    "apps": [],
                },
            },
        },
    )
    for revision in (base, head, sha):
        tree = git(root, "rev-parse", revision + "^{tree}")
        parents = git(root, "show", "-s", "--format=%P", revision).split()
        put(
            f"/git/commits/{revision}",
            {
                "sha": revision,
                "tree": {"sha": tree},
                "parents": [{"sha": parent} for parent in parents],
            },
        )
        entries = []
        for line in git(root, "ls-tree", "-r", revision).splitlines():
            metadata, path = line.split("\t", 1)
            mode, kind, blob = metadata.split()
            entries.append({"path": path, "mode": mode, "type": kind, "sha": blob})
        put(
            f"/git/trees/{tree}?recursive=1",
            {"sha": tree, "truncated": False, "tree": entries},
        )
        for path in (".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"):
            content = git(root, "show", f"{revision}:{path}") + "\n"
            put(
                f"/contents/{path}?ref={revision}",
                {
                    "type": "file",
                    "encoding": "base64",
                    "content": base64.b64encode(content.encode()).decode(),
                },
            )
    put(f"/commits/{sha}/pulls?per_page=100", [{"number": 1}])
    put(
        "/pulls/1",
        {
            "merged": True,
            "merge_commit_sha": sha,
            "user": {"login": "author"},
            "base": {"ref": "main", "repo": {"full_name": "example/repository"}},
            "head": {"sha": head},
        },
    )
    put(
        "/pulls/1/reviews?per_page=100",
        [{"id": 1, "state": "APPROVED", "commit_id": head, "user": {"login": "owner"}}],
    )
    put(
        "/collaborators/owner/permission",
        {"permission": "write", "user": {"login": "owner"}},
    )
    return replies


def declare_sync(root: Path) -> None:
    definitions, secrets = [], []
    accounts = yaml.safe_load((root / "access/service_accounts.yml").read_text())
    for name in (
        "contacts",
        "private_contacts",
        "private_address",
        "shared_address",
        "replay",
        "failed",
        "failed_publish",
        "preview",
        "oversized",
        "revoked",
        "denied_read",
    ):
        columns = {
            "contact_id": "external_id",
            "score": "value",
            "published_id": "generation",
        }
        if name == "private_contacts":
            columns["private_note"] = "note"
        limits = {
            "max_rows": 4,
            "callback_rows": 4,
            "min_interval_seconds": 900,
        }
        definitions.append(
            {
                "name": name,
                "owner": "@owner",
                "principal": "sync_" + name,
                "model": "model.ecommerce_example.dim_sync_contacts",
                "columns": columns,
                "primary_key": ["contact_id"],
                "trigger": "manual",
                "limits": limits,
                "destination": {
                    "adapter": "fixture",
                    "origin": "https://private.test"
                    if name == "private_address"
                    else "https://shared.test"
                    if name == "shared_address"
                    else "https://recipient.test",
                    "secret_names": ["DESTINATION__" + name.upper() + "__TOKEN"],
                },
            }
        )
        if name in {"preview", "oversized"}:
            limits.update(
                max_requests=32, max_bytes=524288, retry_requests=8, timeout_seconds=320
            )
        if name == "oversized":
            definitions[-1]["model"] = "model.ecommerce_example.dim_sync_payloads"
            limits.update(max_rows=17, callback_rows=1)
        secrets.append(
            {
                "name": "DESTINATION__" + name.upper() + "__TOKEN",
                "used_by": ["jobs"],
                "required": True,
                "rotate_days": 90,
                "description": "Synthetic recipient only",
            }
        )
        accounts.append(
            {
                "name": "sync_" + name,
                "owner": "dev@metrics-book.test",
                "roles": ["contacts_exporter", "sales_viewer"],
                "attributes": {},
                "credential_kinds": ["key_pair"],
                "max_key_age_days": 90,
            }
        )
    (root / "syncs.yml").write_text(
        yaml.safe_dump({"version": 1, "syncs": definitions}, sort_keys=False)
    )
    secrets.append(
        {
            "name": "CONNECTION__ACTION_FIXTURE__TOKEN",
            "used_by": ["jobs"],
            "required": True,
            "rotate_days": 90,
            "description": "Synthetic action acceptance recipient only",
        }
    )
    for relative, document in {
        "connections/action_fixture.yml": {
            "kind": "http",
            "origin": "https://recipient.test",
            "secret_names": ["CONNECTION__ACTION_FIXTURE__TOKEN"],
            "allow": [
                {"operation": "create_task", "method": "POST", "path": "/actions"}
            ],
        },
        "actions/send_fixture_task.yml": {
            "label": "Send fixture task",
            "entity": "dim_sync_contacts.contact_id",
            "fields": [{"name": "note", "type": "text", "max": 100, "required": True}],
            "roles": ["admin"],
            "target": {"connection": "action_fixture", "operation": "create_task"},
        },
        # Decided on a typed value, a column of the row and an address, and asked
        # about again before it is sent.
        "actions/send_decided_task.yml": {
            "label": "Send decided task",
            "entity": "dim_sync_contacts.contact_id",
            "fields": [{"name": "note", "type": "text", "max": 100, "required": True}],
            "roles": ["admin"],
            "policy": "decided_task",
            "decide_on": {
                "fields": ["note"],
                "row": ["dim_sync_contacts.decided_state"],
            },
            "target": {"connection": "action_fixture", "operation": "create_task"},
        },
        "access/policies/actions/decided_task.yaml": {
            "apiVersion": "api.cerbos.dev/v1",
            "resourcePolicy": {
                "resource": "action",
                "version": "decided_task",
                "rules": [
                    {
                        "actions": ["submit"],
                        "effect": "EFFECT_ALLOW",
                        "roles": ["admin"],
                        "condition": {
                            "match": {
                                "all": {
                                    "of": [
                                        {"expr": "R.attr.fields.note != 'refused'"},
                                        {"expr": "R.attr.row.decided_state != ''"},
                                        {"expr": "P.attr.email.endsWith('.test')"},
                                    ]
                                }
                            }
                        },
                    }
                ],
            },
        },
        "access/tests/decided_task_test.yaml": DECIDED_TASK_TEST,
    }.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(yaml.safe_dump(document, sort_keys=False))
    (root / "secrets.yml").write_text(yaml.safe_dump(secrets))
    (root / "access/service_accounts.yml").write_text(yaml.safe_dump(accounts))
    policy = root / "access/policies/sync.yaml"
    document = yaml.safe_load(policy.read_text())
    document["resourcePolicy"]["rules"].extend(
        [
            {
                "actions": ["send"],
                "effect": "EFFECT_DENY",
                "roles": ["contacts_exporter"],
                "condition": {
                    "match": {
                        "expr": "request.resource.id == 'denied_read' && "
                        "request.resource.attr.operation == 'read'"
                    }
                },
            },
            {
                "actions": ["send"],
                "effect": "EFFECT_ALLOW",
                "roles": ["contacts_exporter"],
                "condition": {
                    "match": {"expr": "request.resource.attr.restricted == false"}
                },
            },
            {
                "actions": ["list", "status", "run", "preview", "discard"],
                "effect": "EFFECT_ALLOW",
                "roles": ["admin"],
            },
        ]
    )
    policy.write_text(yaml.safe_dump(document))


def image_id(tag: str) -> str:
    return run(["docker", "image", "inspect", "--format", "{{.Id}}", tag]).strip()


def image_reference(tag: str) -> str:
    descriptor = json.loads(
        run(
            [
                "docker",
                "image",
                "inspect",
                "--format",
                "{{json .Descriptor}}",
                tag,
            ]
        )
    )
    digest: str = descriptor["digest"]
    return tag + "@" + digest


def fixture_image(stack: E2eStack, tag: str) -> None:
    record_resource("image", tag)
    root = stack.root.parent / "recipient"
    (root / "adapter.txt").write_text("\nADAPTERS = (" + repr(DESCRIPTOR) + ",)\n")
    production = core_images(locate(stack.root, CORE_ROOT)).jobs
    original = image_id(production)
    script = """
import certifi, hashlib, json, sys
from pathlib import Path
from metrics_book.project.sync_adapters import ADAPTERS
from metrics_book_runner import (sync_sender, sync_worker, action_lane,
                                 identity, protection)
from metrics_book import sync_catalog
assert not any(a.name=='fixture' for a in ADAPTERS)
assert sys.stdin.read().encode() not in Path(certifi.where()).read_bytes()
print(json.dumps([hashlib.sha256(Path(m.__file__).read_bytes()).hexdigest()
                  for m in (sync_sender,sync_worker,sync_catalog,
                            action_lane,identity,protection)]))
"""
    hashes = run(
        [
            "docker",
            "run",
            "--rm",
            "-i",
            "--network=none",
            "--name",
            e2e_name(stack.root.parent.name, stack.warehouse, "purity"),
            "--entrypoint",
            "python",
            original,
            "-I",
            "-c",
            script,
        ],
        stdin=(root / "certificate.pem").read_text(),
    )
    (root / "Dockerfile").write_text(f"""FROM {image_reference(production)}
USER 0:0
RUN --mount=type=bind,source=adapter.txt,target=/adapter.txt \\
 --mount=type=bind,source=certificate.pem,target=/certificate.pem \\
 python -I -c "from pathlib import Path; import certifi; \\
import metrics_book.project.sync_adapters as a; p=Path(a.__file__); \\
p.write_text(p.read_text()+Path('/adapter.txt').read_text()); \\
p=Path(certifi.where()); \\
p.write_bytes(p.read_bytes()+Path('/certificate.pem').read_bytes())"
USER 1000:1000
""")
    run(["docker", "build", "--tag", tag, str(root)])
    unchanged = script[script.index("print(json.dumps") :]
    probe = (
        "import hashlib,json; from pathlib import Path; "
        "from metrics_book_runner import sync_sender,sync_worker,action_lane; "
        "from metrics_book_runner import identity,protection; "
        "from metrics_book import sync_catalog; " + unchanged
    )
    assert (
        run(
            [
                "docker",
                "run",
                "--rm",
                "--network=none",
                "--name",
                e2e_name(stack.root.parent.name, stack.warehouse, "hashes"),
                "--entrypoint",
                "python",
                tag,
                "-I",
                "-c",
                probe,
            ]
        )
        == hashes
    )


@contextmanager
def enabled_stack(
    warehouse: str, *, group: str = "reverse_etl_sync", tracked_lock: bool = False
) -> Iterator[E2eStack]:
    repository = label("mb-e2e", checkout_id(CORE_ROOT, "-"), separator="-")
    tag = f"{repository}:sync-{uuid4().hex}"
    # Every mb build --core in the session retags the checkout's shared core
    # api tag, which would leave name:tag@digest unresolvable mid-run.
    api_tag = f"{repository}:sync-api-{uuid4().hex}"
    original_tags: list[str] = []
    try:
        with running_stack(
            warehouse,
            group=group,
            prepare=lambda root: prepare(
                root, warehouse, tracked_lock=tracked_lock, group=group
            ),
            with_monitoring=True,
        ) as stack:
            try:
                assert_private_timing(stack)
                original_tags = list(stack._stack.images.environment().values())
                fixture_image(stack, tag)
                root = stack.root
                manifest = root / "transform/target/manifest.json"
                manifest.parent.mkdir(exist_ok=True)
                manifest.write_text(
                    run(
                        [
                            "docker",
                            "run",
                            "--rm",
                            "--name",
                            tag.replace(":", "_") + "_manifest",
                            "--entrypoint",
                            "cat",
                            stack.jobs_image,
                            "/project/transform/target/manifest.json",
                        ]
                    )
                )
                nodes = json.loads(manifest.read_text())["nodes"]
                (
                    CORE_ROOT / f".metrics_book/state/i-8ag6-{warehouse}-manifest.json"
                ).write_text(
                    json.dumps(
                        {
                            name: {
                                key: node[key] for key in ("schema", "config", "fqn")
                            }
                            for name, node in nodes.items()
                            if name.startswith("model.ecommerce_example.dim_sync_")
                        }
                    )
                )
                commit_project(root)
                branch, base = (
                    git(root, "branch", "--show-current"),
                    git(root, "rev-parse", "HEAD"),
                )
                git(root, "switch", "-c", "synthetic_sync")
                declare_sync(root)
                commit_project(root)
                head = git(root, "rev-parse", "HEAD")
                git(root, "switch", branch)
                git(
                    root,
                    "merge",
                    "--no-ff",
                    "synthetic_sync",
                    "-m",
                    "Review the synthetic sync",
                )
                sha = git(root, "rev-parse", "HEAD")
                fixture = root.parent / "recipient"
                (fixture / "replies.json").write_text(
                    json.dumps(review_replies(root, base, head, sha))
                )
                planner = """
import json,sys
from pathlib import Path
from metrics_book.dev.images import CoreImages,base_images,project_build_commands
from metrics_book.dev.workspace import locate
root,core,api,jobs,sha=map(str,sys.argv[1:])
print(json.dumps(project_build_commands(locate(Path(root),Path(core)),sha,
    CoreImages(api,jobs),base_images(Path(root)/'compose.yml'))))
"""
                record_resource("image", api_tag)
                run(
                    [
                        "docker",
                        "tag",
                        core_images(locate(root, CORE_ROOT)).api,
                        api_tag,
                    ]
                )
                api = image_reference(api_tag)
                planner_root = fixture / "planner"
                shutil.copytree(
                    CORE_ROOT / "apps/cli/src/metrics_book",
                    planner_root / "metrics_book",
                )
                registry = planner_root / "metrics_book/project/sync_adapters.py"
                registry.write_text(
                    registry.read_text() + "\nADAPTERS = (" + repr(DESCRIPTOR) + ",)\n"
                )
                commands = json.loads(
                    run(
                        [
                            sys.executable,
                            "-c",
                            planner,
                            str(root),
                            str(CORE_ROOT),
                            api,
                            image_reference(tag),
                            sha,
                        ],
                        env={"PYTHONPATH": str(planner_root)},
                    )
                )
                for command in commands:
                    run(command, cwd=root)
                images = project_images(load_project(root).stack.name, sha)
                stack._stack = replace(
                    stack._stack,
                    images=images,
                    with_previews=provision_previews(
                        stack._stack, SubprocessExecutor()
                    ),
                )
                stack.jobs_image = images.jobs
                compose_file = root / "compose.yml"
                compose = yaml.safe_load(compose_file.read_text())
                activated = yaml.safe_load(
                    project_compose(load_project(root).stack.name, syncs_enabled=True)
                )
                compose["volumes"]["sync_state"] = activated["volumes"]["sync_state"]
                compose["services"]["jobs"]["volumes"].extend(
                    volume
                    for volume in activated["services"]["jobs"]["volumes"]
                    if volume.get("source") == "sync_state"
                )
                compose["services"]["api"]["environment"].update(
                    {
                        "GITHUB_REVIEW_TOKEN": "synthetic-only",
                        "SYNC_REPOSITORY": "example/repository",
                        "SYNC_BRANCH": "main",
                        "SYNC_ACTIVATION_SHA": base,
                        "SYNC_DEFINITION_DIGEST": definition_digest(root),
                    }
                )
                jobs = compose["services"]["jobs"]["environment"]
                jobs.update(
                    {
                        "SYNC_STATE_URI": activated["services"]["jobs"]["environment"][
                            "SYNC_STATE_URI"
                        ],
                        "SYNC_GRANT_DATABASE_URL": "postgresql://sync_grant_consumer:synthetic-only@postgres/metrics_book",
                        "SYNC_RESULT_WRITER_DATABASE_URL": "postgresql://sync_result_writer:synthetic-only@postgres/metrics_book",
                        "WAREHOUSE_EXPORT_READER_DATABASE_URL": "postgresql://warehouse_export_reader:synthetic-only@postgres/warehouse",
                        "SYNC_API_ORIGIN": stack.url,
                        "CONNECTION__ACTION_FIXTURE__TOKEN": "synthetic-only-action",
                    }
                )
                jobs.update(
                    {
                        sync.destination.secret_names[0]: "synthetic-only-" + sync.name
                        for sync in load_project(root).syncs
                    }
                )
                # The opt-in mb secrets provision --enable-delivery makes: it
                # names the roles, and the shipped pg_hba.conf and
                # 05_sender_hba.sh turn that into rules. Both warehouse cases
                # log in as the export reader to prove its confinement, so
                # both use sync_postgres. That is one role wider than a DuckDB
                # operator gets, where provision chooses sync.
                assert len(delivery_logins(load_project(root))) >= 2
                compose["services"]["postgres"]["environment"]["MB_DELIVERY_ROLES"] = (
                    "sync_postgres"
                )
                compose_file.write_text(yaml.safe_dump(compose, sort_keys=False))
                # Recreated with the opt-in; its health check writes the rules.
                stack.compose("up", "--detach", "--wait", "postgres")
                stack.compose(
                    "exec",
                    "-T",
                    "postgres",
                    "psql",
                    "--username=postgres",
                    "--dbname=metrics_book",
                    "--set=ON_ERROR_STOP=1",
                    "--command",
                    "alter role sync_grant_consumer login password 'synthetic-only'; "
                    "alter role sync_result_writer login password 'synthetic-only'; "
                    "alter role warehouse_export_reader login "
                    "password 'synthetic-only';",
                )
                stack.compose(
                    "up", "--detach", "--wait", "api", "jobs", "cerbos", "anfra"
                )
                stack.wait_api()
                assert_shipped_sender_rules(stack)
                stack.login("dev@metrics-book.test", "sync", write=True)
                yield stack
            finally:
                # Invalid synthetic declarations must not prevent teardown.
                (stack.root / "syncs.yml").unlink(missing_ok=True)
    finally:
        for image in [tag, api_tag, *original_tags]:
            if run(["docker", "image", "ls", "--quiet", image]).strip():
                run(["docker", "image", "rm", image])


def assert_shipped_sender_rules(stack: E2eStack) -> None:
    """The delivery logins were admitted by the rules the image shipped."""
    rows = stack.compose(
        "exec",
        "-T",
        "postgres",
        "psql",
        "--username=postgres",
        "--dbname=metrics_book",
        "--no-psqlrc",
        "--tuples-only",
        "--no-align",
        "--set=ON_ERROR_STOP=1",
        "--command",
        "select (select count(*) from pg_hba_file_rules where error is not null)"
        " || '|' || coalesce((select string_agg(d || ':' || u, ',' order by d, u) "
        "from pg_hba_file_rules, unnest(database) as d, unnest(user_name) as u "
        "where file_name like '%/metrics-book-sender-hba.conf' "
        "and error is null), '')",
    ).strip()
    errors, pairs = rows.split("|")
    assert errors == "0", rows
    # Exactly the sync_postgres pairs: no other role or database is admitted.
    assert pairs == (
        "metrics_book:sync_grant_consumer,metrics_book:sync_result_writer,"
        "warehouse:warehouse_export_reader"
    ), rows


def recipient(stack: E2eStack, name: str = "events.json") -> Any:
    return json.loads((stack.root.parent / "recipient/observations" / name).read_text())


def mode(stack: E2eStack, value: str) -> None:
    (stack.root.parent / "recipient/mode").write_text(value)


def lane_holders(stack: E2eStack) -> dict[str, Any]:
    """Bounded sync-lock diagnostics without activity text or arbitrary names."""
    return {
        "locks": stack.sql(
            "migrator",
            "metrics_book",
            "select l.pid, a.application_name='metrics_book_sync_worker' as worker, "
            "a.usename='jobs_rw' as jobs_role, a.state='idle' as idle, "
            "extract(epoch from now() - a.backend_start)::int as backend_age_s, "
            "extract(epoch from now() - a.state_change)::int as state_age_s "
            "from pg_locks l left join pg_stat_activity a using (pid) "
            "where l.locktype='advisory' and l.granted and l.objsubid=1 "
            "and l.classid::bigint=((hashtext('metrics_book.sync_lane')::bigint "
            ">> 32) & 4294967295) "
            "and l.objid::bigint=(hashtext('metrics_book.sync_lane')::bigint "
            "& 4294967295) order by l.pid limit 8",
        ),
        "runs": stack.sql(
            "migrator",
            "metrics_book",
            "select status, "
            "extract(epoch from now() - started_at)::int as started_s_ago, "
            "extract(epoch from now() - finished_at)::int as finished_s_ago "
            "from run where job='sync' order by started_at desc limit 6",
        ),
    }


def wait_sync(stack: E2eStack, request_id: str, timeout: int = 90) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = stack.sql(
            "jobs_rw",
            "metrics_book",
            "select r.id,r.status,r.error,s.detail from job_request j "
            "left join run r on r.id=j.run_id left join run_step s "
            "on s.run_id=r.id and s.kind in ('sync_send','sync_extract') where j.id=%s",
            (request_id,),
        )
        if rows and rows[0]["status"] in ("passed", "failed"):
            return rows[0]
        time.sleep(0.1)
    raise AssertionError("Sync request did not finish within its test deadline")


def queue(stack: E2eStack, name: str, **body: object) -> str:
    (stack.root.parent / "recipient/expected_sync").write_text(name)
    response = stack.signed_in_client("dev@metrics-book.test").post(
        f"/api/v1/sync/{name}/run",
        json=body,
    )
    assert response.status_code == 202, response.text
    request_id: str = response.json()["request_id"]
    return request_id


def puts(stack: E2eStack) -> list[dict[str, Any]]:
    return [event for event in recipient(stack) if event["method"] == "PUT"]


def sync_cli(
    stack: E2eStack, *args: str, observe: bool = False, deadline: float | None = None
) -> tuple[int, Any]:
    def remaining() -> float | None:
        if deadline is None:
            return None
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise subprocess.TimeoutExpired("sync status observation", 0)
        return seconds

    settings = {"PATH": os.environ["PATH"], "HOME": str(stack.credential_root / "sync")}
    if observe:
        # The observer runs docker exec, and the credential-free HOME has no
        # Docker context, so the caller's endpoint is passed explicitly.
        settings.update(
            MB_SYNC_API_ORIGIN=stack.url,
            MB_SYNC_JOBS_CONTAINER=stack.services(timeout=remaining())["jobs"]["Name"],
            DOCKER_HOST=docker_endpoint(timeout=remaining()),
        )
    result = subprocess.run(
        [str(MB), "sync", *args, "--url", stack.url, "--json"],
        env=settings,
        cwd=CORE_ROOT,
        capture_output=True,
        text=True,
        timeout=75 if deadline is None else remaining(),
        check=False,
    )
    return result.returncode, json.loads(result.stdout)


def check_definitions(stack: E2eStack, base: str) -> tuple[int, list[dict[str, Any]]]:
    checked = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.syncs",
            "--protected-base",
            base,
            str(stack.root),
        ],
        cwd=stack.root,
        env={**os.environ, "PYTHONPATH": str(stack.root.parent / "recipient/planner")},
        capture_output=True,
        text=True,
        check=False,
    )
    assert not checked.stderr, checked.stderr
    return checked.returncode, [
        json.loads(line) for line in checked.stdout.splitlines()
    ]


def change_evidence(
    stack: E2eStack, sql: str, parameters: tuple[object, ...] = ()
) -> None:
    stack.compose(
        "exec",
        "-T",
        "api",
        "node",
        "--input-type=module",
        "-e",
        """
import pg from 'pg';
const client = new pg.Client({connectionString:process.env.MIGRATOR_DATABASE_URL});
await client.connect();
try { await client.query(process.argv[1],JSON.parse(process.argv[2])); }
finally { await client.end(); }
""",
        sql,
        json.dumps(parameters),
    )


def lane_pids(
    stack: E2eStack, action: Literal["inspect", "hold", "kill"] = "inspect"
) -> dict[str, list[int]]:
    """The renderer (1002) and sync (1003) lane processes in jobs.

    hold stops the renderer's supervisor with SIGSTOP and names it in
    held_renderer, so it stays alive however quickly Chromium finishes; the
    test resumes that exact peer. kill ends the one live sync child.
    """
    document: dict[str, list[int]] = json.loads(
        stack.compose(
            "exec",
            "-T",
            "jobs",
            "python",
            "-I",
            "-c",
            """
import json,os,signal,sys
from pathlib import Path
lanes = {'1002': [], '1003': []}
for path in Path('/proc').glob('[0-9]*/status'):
    try:
        fields = dict(line.split(':',1) for line in path.read_text().splitlines())
    except FileNotFoundError:
        continue
    uid = fields['Uid'].split()[0]
    if uid in lanes:
        lanes[uid].append(int(path.parent.name))
        assert fields['Groups'].strip() == ''
if sys.argv[1]=='hold':
    assert lanes['1002'], 'The live renderer must be held'
    peer = min(lanes['1002'])
    os.kill(peer,signal.SIGSTOP)
    lanes['held_renderer'] = [peer]
if sys.argv[1]=='kill':
    assert len(lanes['1003']) == 1
    os.kill(lanes['1003'][0],signal.SIGKILL)
print(json.dumps(lanes))
""",
            action,
        )
    )
    return document


def resume_renderer(stack: E2eStack, pid: int) -> None:
    stack.compose(
        "exec",
        "-T",
        "jobs",
        "python",
        "-I",
        "-c",
        "import os,signal,sys; "
        "os.kill(int(sys.argv[1]),0); os.kill(int(sys.argv[1]),signal.SIGCONT)",
        str(pid),
    )


def wait_puts(stack: E2eStack, count: int, timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if len(puts(stack)) >= count:
            return
        time.sleep(0.05)
    raise AssertionError("Recipient did not accept the expected request")


LIVE_TIMING = """
import json, urllib.request
def read(url):
    with urllib.request.urlopen(url, timeout=30) as response:
        return json.load(response)
groups = read('http://vmalert:8880/api/v1/rules')['data']['groups']
print(json.dumps({
    'rules': [
        [group['interval'], rule['duration']]
        for group in groups for rule in group['rules']
        if rule['name'] == 'metrics_book_job_exit_failed'
    ],
    'alertmanager': read('http://alertmanager:9093/api/v2/status')['config']['original'],
}))
"""


def assert_private_timing(stack: E2eStack) -> None:
    """Read the live hold and notification timings the sync alert waits use."""
    live = stack.jobs_python(LIVE_TIMING, service="phase_7_probe")
    assert live["rules"] == [[5, 5]], live["rules"]
    route = yaml.safe_load(live["alertmanager"])["route"]
    assert (
        route["group_wait"],
        route["group_interval"],
        route["repeat_interval"],
    ) == ("0s", "5s", "4h"), route


def wait_alert(stack: E2eStack, status: str, since: int) -> None:
    """Wait for a sync alert notification among the recipient's events after since.

    The recipient keeps every event of the module's stack, so each test names
    where its own events start.
    """
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        if any(
            alert["status"] == status
            and alert["labels"].get("job") == "sync"
            and alert["labels"].get("alertname") == "metrics_book_job_exit_failed"
            for event in recipient(stack)[since:]
            if event["method"] == "POST"
            for alert in event["alert"]["alerts"]
        ):
            return
        time.sleep(2)
    raise AssertionError(f"Native sync alert did not become {status}")


def action_child(stack: E2eStack) -> int:
    """The process of the action's sender, once it runs as its own user. Nothing of
    its environment is read."""
    return int(
        stack.compose(
            "exec",
            "-T",
            "jobs",
            "python",
            "-I",
            "-c",
            r"""
import time
from pathlib import Path
deadline=time.monotonic()+20
while time.monotonic()<deadline:
    for process in Path('/proc').iterdir():
        if not process.name.isdigit():
            continue
        try:
            arguments=(process/'cmdline').read_bytes().split(b'\0')
            if b'metrics_book_runner.action_lane' not in arguments:
                continue
            # setpriv carries the child's arguments as the worker's uid 1001
            # until it switches to 1005 and executes Python; judge the child.
            if arguments[0]==b'/usr/bin/setpriv':
                continue
            status=(process/'status').read_text()
        except (FileNotFoundError, ProcessLookupError):
            continue
        identity=next(line for line in status.splitlines() if line.startswith('Uid:'))
        assert identity.split()[1:]==['1005']*4, identity
        print(process.name)
        raise SystemExit(0)
    time.sleep(0.02)
raise AssertionError('Isolated action child did not start')
""",
        )
    )


def assert_private_child(stack: E2eStack, pid: int, *, users: tuple[int, ...]) -> None:
    """`users`: as whom to try to read the child. Each must be refused."""
    stack.compose(
        "exec",
        "-T",
        "jobs",
        "python",
        "-m",
        "metrics_book_runner.identity",
        "/app/.venv/bin/python",
        "-I",
        "-c",
        """
import os,subprocess,sys
from pathlib import Path
from metrics_book_runner.identity import lane_command
probe = '''
import os,sys
from pathlib import Path
for path in [Path('/proc') / sys.argv[1] / 'environ']:
    try:
        fd = os.open(path,os.O_RDONLY)
    except PermissionError:
        pass
    else:
        os.close(fd)
        raise AssertionError('Peer can open protected process environment')
if os.geteuid() != 1003:
    try:
        with os.scandir(Path.from_uri(sys.argv[2])):
            pass
    except PermissionError:
        pass
    else:
        raise AssertionError('Peer can enumerate private dlt state')
'''
for uid in map(int,sys.argv[2:]):
    subprocess.run(lane_command(uid,[sys.executable,'-I','-c',probe,sys.argv[1],
        os.environ['SYNC_STATE_URI']]),env={},check=True)
""",
        str(pid),
        *map(str, users),
    )


def action_failure_diagnostics(
    stack: E2eStack, send_id: str | None
) -> dict[str, object]:
    """Closed queue/process state only, retained before disposable stack cleanup."""
    summary = api_startup_diagnostics(stack.root, service="jobs")
    try:
        (workers,) = stack.sql(
            "migrator",
            "metrics_book",
            "select count(*)::int as workers from pg_stat_activity "
            "where application_name='metrics_book_action_worker'",
        )
        summary["dispatcher_connections"] = int(workers["workers"])
        if send_id is not None:
            rows = stack.sql(
                "migrator",
                "metrics_book",
                "select s.status,s.reason,s.started_at is not null as started,"
                "s.finished_at is not null as finished,"
                "exists(select from action_send_grant g where g.send_id=s.id "
                "and g.consumed_at is not null) as consumed "
                "from action_send s where s.id=$1",
                (send_id,),
            )
            if rows:
                row = rows[0]
                summary["send_status"] = (
                    row["status"]
                    if row["status"] in {"pending", "sending", "done", "failed"}
                    else "unexpected"
                )
                reasons = {
                    "grant_expired",
                    "access_changed",
                    "connection_changed",
                    "destination_refused",
                    "destination_unavailable",
                    "request_refused",
                    "response_too_large",
                    "sender_failed",
                }
                summary["send_reason"] = (
                    row["reason"]
                    if row["reason"] in reasons or row["reason"] is None
                    else "unexpected"
                )
                summary.update(
                    {
                        name: row[name] is True
                        for name in ("started", "finished", "consumed")
                    }
                )
        summary["recipient_requests"] = len(recipient(stack, "action_events.json"))
    except (CommandError, OSError, ValueError, KeyError, TypeError):
        summary["queue_probe"] = "unavailable"
    try:
        counts = json.loads(
            stack.compose(
                "exec",
                "-T",
                "jobs",
                "python",
                "-I",
                "-c",
                r"""
import json
from pathlib import Path
counts={'action_children':0,'sync_observers':0}
for process in Path('/proc').iterdir():
    if not process.name.isdigit():
        continue
    try:
        arguments=(process/'cmdline').read_bytes().split(b'\0')
        status=(process/'status').read_text()
    except (FileNotFoundError,ProcessLookupError,PermissionError):
        continue
    identity=next(line for line in status.splitlines() if line.startswith('Uid:'))
    if identity.split()[1] not in ('1003','1005'):
        continue
    counts['action_children']+=b'metrics_book_runner.action_lane' in arguments
    counts['sync_observers']+=(b'metrics_book_runner.protection' in arguments
                               and b'observe' in arguments)
print(json.dumps(counts))
""",
            )
        )
        for name in ("action_children", "sync_observers"):
            if type(counts[name]) is int and 0 <= counts[name] <= 65536:
                summary[name] = counts[name]
    except (CommandError, OSError, ValueError, KeyError, TypeError):
        summary["process_probe"] = "unavailable"
    return summary
