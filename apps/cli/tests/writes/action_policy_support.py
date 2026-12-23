"""The `refund` action of `mb help actions`, written into a project as it reads."""

import re
from pathlib import Path

from writes_support import declarations, write

from metrics_book import help_topics

POLICY = "access/policies/actions/refund.yaml"
SUITE = "access/tests/refund_test.yaml"
ACTION = "actions/refund.yml"
ORDERS = """Model orders {
  type: 'table'
  table_name: 'marts.orders'
  data_source_name: 'serve'
  dimension order_id {
    type: 'text'
    primary_key: true
    definition: @sql {{ #SOURCE.order_id }};;
  }
  dimension status {
    type: 'text'
    definition: @sql {{ #SOURCE.status }};;
  }
  dimension country {
    type: 'text'
    definition: @sql {{ #SOURCE.country }};;
  }
}
"""


def help_files() -> dict[str, str]:
    """Each file of the example, by the path its first line names."""
    text = Path(help_topics.__file__).with_name("actions.md").read_text()
    found = dict(re.findall(r"```yaml\n# (\S+)\n(.*?)```", text, re.DOTALL))
    return {path: found[path] for path in (ACTION, POLICY, SUITE)}


def write_refund(root: Path) -> None:
    """The example, on the fixture's connection and a model of its orders."""
    for path, text in help_files().items():
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text.replace("connection: shop", "connection: crm"))
    connection = declarations()["connections/crm.yml"]
    connection["allow"].append(
        {"operation": "refund", "method": "POST", "path": "/o/{entity_key}/refunds"}
    )
    write(root, "connections/crm.yml", connection)
    (root / "semantic/models/orders.model.aml").write_text(ORDERS)
