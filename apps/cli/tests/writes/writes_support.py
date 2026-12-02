from pathlib import Path
from typing import Any

import yaml

ENTITY = "dim_customers_base__customers.customer_country_code"
KEY = "dim_customers_base__customers.customer_id"
METRIC = "total_net_sales_excl_vat"
BY = "fct_orders_base__orders.shipping_country_code"


def write(root: Path, relative: str, document: object) -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(document, sort_keys=False))
    return path


def declarations() -> dict[str, Any]:
    return {
        "records/customer_note.yml": {
            "entity": ENTITY,
            "key": KEY,
            "fields": [
                {"name": "note", "type": "text", "max": 2000},
                {"name": "due", "type": "date", "required": True},
                {"name": "kind", "type": "choice", "options": ["call", "visit"]},
            ],
            "edit": "own",
            "publish": True,
        },
        "records/annotation.yml": {
            "attach": {"metrics": "any", "date": "range", "narrow_by": [BY]},
            "fields": [{"name": "text", "type": "text", "max": 280}],
            "edit": "role",
            "roles": ["sales_viewer"],
        },
        "records/metric_follow_up.yml": {
            "attach": {"metrics": [METRIC], "date": "point", "narrow_by": []},
            "fields": [
                {"name": "status", "type": "choice", "options": ["open", "done"]},
                {"name": "assignee", "type": "person"},
            ],
            "edit": "own",
        },
        "actions/log_follow_up.yml": {
            "label": "Log follow-up",
            "entity": ENTITY,
            "fields": [
                {"name": "due", "type": "date", "required": True},
                {"name": "note", "type": "text", "max": 500},
            ],
            "target": {"records": "customer_note"},
            "roles": ["sales_viewer"],
        },
        "actions/create_task.yml": {
            "label": "Create task",
            "entity": ENTITY,
            "fields": [{"name": "note", "type": "text", "max": 500}],
            "target": {"connection": "crm", "operation": "create_task"},
            "roles": ["sales_viewer"],
        },
        "connections/crm.yml": {
            "kind": "http",
            "origin": "https://crm.example.com",
            "secret_names": ["CONNECTION__CRM__TOKEN"],
            "allow": [
                {"operation": "create_task", "method": "POST", "path": "/tasks/{note}"}
            ],
        },
        "alerts/net_sales_up.yml": {
            "metric": METRIC,
            "when": {"change": "+10%", "against": "prior_period"},
            "by": [BY],
            "grain": "week",
            "severity": "warning",
            "notify": ["owner", "followers", "sales_viewer"],
            "follow_up": {"records": "metric_follow_up", "assign": "owner"},
        },
        "secrets.yml": [
            {
                "name": "CONNECTION__CRM__TOKEN",
                "used_by": ["jobs"],
                "description": "CRM token",
                "required": True,
                "rotate_days": 90,
            }
        ],
    }
