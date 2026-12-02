"""Semantic roots for the anfra check to run on, written to a temp folder."""

from collections.abc import Mapping
from pathlib import Path

import yaml
from cli_support import minimal_compose

MODEL = """\
Model fct_orders {
  type: 'table'
  label: 'Orders'
  data_source_name: 'serve'
  table_name: '"marts"."fct_orders"'

  dimension order_id {
    label: 'Order ID'
    type: 'text'
    primary_key: true
    definition: @sql {{ #SOURCE.order_id }};;
  }
  dimension country_code {
    label: 'Country code'
    type: 'text'
    definition: @sql {{ #SOURCE.country_code }};;
  }
  dimension net_sales_excl_vat_eur {
    label: 'Net sales excl VAT (EUR)'
    type: 'number'
    definition: @sql {{ #SOURCE.net_sales_excl_vat_eur }};;
  }
}
"""

DATASET = """\
Dataset sales {
  label: 'Sales'
  data_source_name: 'serve'
  models: [fct_orders]
  relationships: []

  metric total_net_sales {
    label: 'Total net sales'
    type: 'number'
    definition: @aql sum(fct_orders.net_sales_excl_vat_eur) ;;
  }
}
"""

REPORT = """\
<!doctype html>
<script>
  const app = Anfra.createApp({ title: 'Sales' });
  const trend = app.createQuery('trend', {
    dataset: 'sales',
    aql: `
      explore {
        dimensions { country: fct_orders.country_code }
        measures { total_net_sales }
      }
    `,
  });
  const country = app.createFilter('country', {
    dataset: 'sales',
    field: 'fct_orders.country_code',
  });
  const tier = app.createFilter('tier', { type: 'string', options: ['Gold'] });
</script>
"""

CORE_COMPOSE = Path(__file__).resolve().parents[4] / "stack/compose.yml"
MODEL_FILE = "models/fct_orders.model.aml"
DATASET_FILE = "datasets/sales.dataset.aml"
REPORT_FILE = "apps/sales.html"
VALID = {MODEL_FILE: MODEL, DATASET_FILE: DATASET, REPORT_FILE: REPORT}


def write_root(
    base: Path, files: Mapping[str, str] = VALID, *, template: bool = False
) -> Path:
    """A semantic root with files (path under semantic/ to text); returns the root.

    A project's is `base/semantic` beside its stack.yml and compose.yml; a
    template's is `base/templates/ecommerce/semantic`, with the compose file of
    the core's stack/ beside it. Both pin the anfra image the core pins.
    """
    compose = base / ("stack/compose.yml" if template else "compose.yml")
    compose.parent.mkdir(parents=True, exist_ok=True)
    compose.write_text(yaml.safe_dump(minimal_compose()))
    home = base / "templates/ecommerce" if template else base
    home.mkdir(parents=True, exist_ok=True)
    (home / ("template.yml" if template else "stack.yml")).write_text("id: x\n")
    root = home / "semantic"
    for relative, text in files.items():
        write(root / relative, text)
    return root


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
