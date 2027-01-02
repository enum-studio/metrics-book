---
title: Metrics
description: How the semantic layer defines each number once, in files in git, with a description an agent can read.
---

Define each metric once in your project. Pages, reports, the API and the MCP connector use the same definition. People and agents can look up what the number means, how it is calculated and how it can mislead.

## The semantic layer

Metrics Book uses anfra, the engine from Holistics. The definition files in `semantic/` use AML. The expressions that calculate numbers use AQL. Use the skills pinned in your project and `anfra validate` to check which syntax your version accepts. [Holistics' AML and AQL reference](https://amql.org/)

- `semantic/models/` holds AML models that map the marts built by dbt.
- `semantic/datasets/` holds AML datasets that join models and define metrics. A dimension is a field you group or filter by, such as sales channel. A metric is a number you compute, such as total net sales.
- `semantic/apps/` holds HTML reports. `pages/` holds Pages composed from blocks. [Build Pages and reports](/docs/guides/pages/)

## One definition per metric

Each metric has a stable key, a display label, tags, a definition and a description. In the ecommerce template, `ecommerce_sales.total_net_sales_excl_vat` displays **Total net sales excl VAT** and calculates it from the order-lines model measure in AQL.

```txt
definition: @aql fct_orders_base__order_lines.total_net_sales_excl_vat ;;
```

Create a new metric when a business question needs a different calculation, such as sales before refunds. For a period comparison, query the same metric for two periods. For a breakdown, such as orders by channel, query the same metric with the field. Its definition stays the same, and neither is a metric of its own. `mb check` warns with `semantic.breakdown_metric` when a metric repeats another one for a single value of a field.

A ratio divides the total of the top by the total of the bottom, `safe_divide(sum(a), sum(b))`. The average of several ratios weighs a small group as much as a large one, so `mb check` refuses a metric that averages or sums a ratio, an average or a median (`semantic.average_of_averages`). An average of totals, such as the average day, is fine. So is an amount of each row without VAT or in another currency, and the sum of a discount shared out over the lines of an order.

The check reads AQL, and of SQL only a dimension that is one division of two columns. It cannot see a rate that a dbt model or any other `@sql` field has already worked out: keep the top and the bottom of such a rate as columns, and divide their totals in the metric.

## Describe how to use the number

A metric description starts with three non-empty sections, each once and in this order.

| Section | What it says |
|---|---|
| Definition | What the number is, in one sentence, two at most |
| Question | The question it answers, as a person asks it |
| Formula | The calculation in words: what it combines, what one row is and which day it counts on |

Optional sections follow in this order. Use only the sections that help the reader, and say each fact in one section only.

| Section | What it says |
|---|---|
| Decision | Who decides what with it |
| Left out | What is not in the number, as one comma-separated line without links |
| Watch out | How it can mislead, as a list. Each item opens with the point as a short sentence |
| Use instead | The metrics for a nearby question, one `- [words](/catalog/metrics/<dataset>/<metric>): what that one shows` line each |
| When it moves | What to check first, then one `- [words](/catalog/metrics/<dataset>/<metric>): same way, why` line for each metric it moves with (`same way`, `opposite way` or `either way`) |
| Short name | The one name the metric's page, tiles, chart labels and table headings show |
| Also called | Searchable aliases, separated by commas |
| Read it by | Dimensions to group or filter by |

Agents read the same sections. `search` and `get_dataset` show "Use instead" beside each metric, so an agent can tell two look-alikes apart before it picks one. `get_metric` gives every section. `get_dataset` shows one line for each field, and the agent asks for the full text of the fields it picks.

A metric tagged `importance:critical` or `importance:high` gets a warning from `mb check` while Decision, Watch out or When it moves is not written.

For example, the net sales description in the ecommerce template includes these sections.

```txt
metric total_net_sales_excl_vat {
  label: 'Total net sales excl VAT'
  description: '''
    **Definition:** What customers paid for items, after sale prices, discounts and refunds.
    **Question:** How much did we sell, once refunds are taken off?
    **Formula:** [Net sales before refunds](/catalog/metrics/ecommerce_sales/total_net_sales_before_refunds_excl_vat) less [Refunds](/catalog/metrics/ecommerce_sales/total_refunds_excl_vat), on the day the order was placed.
    **Left out:** shipping, VAT, gift cards, cancelled orders, test orders
    **Watch out:**
    - Recent weeks read high. A refund counts on the day of the order, so it can still arrive.
    **Use instead:**
    - [Checkout total](/catalog/metrics/ecommerce_sales/total_order_value_incl_vat): what customers paid at checkout, with shipping and VAT
    - [Gross sales](/catalog/metrics/ecommerce_sales/total_gross_sales_excl_vat): the same items at list price
    **Short name:** Net sales
    **Also called:** net revenue, revenue
  '''
  definition: @aql fct_orders_base__order_lines.total_net_sales_excl_vat ;;
}
```

### Show a short name on pages

A label says exactly what a number is, so it can be too long for a tile. Add a **Short name** line to the metric's description, above **Also called**.

```txt
**Short name:** Sales
```

- The metric's page, tiles, chart labels, table headings, the home's key numbers and exports show the short name. Hovering it on a tile or chart shows the full one. The metric's page shows the label below the title, and the catalog's lists keep showing the label.
- A metric without a short name shows its label, as before.
- A metric marked `hidden: true` in its dataset stays out of the catalog's lists and search, but a page that draws it still shows its short name and the same freshness chip as any other metric. `hidden` is a display flag, not access: a metric the reader may not see shows neither.
- A page's own `label:` replaces the short name on that page.
- Queries, filters, page addresses and CSV headings keep the metric's key, so a new short name breaks nothing.
- A short name is one plain name of at most 30 characters. `mb check` refuses a short name that another metric has as its short name, label, key or alias.
- Short names are compared without case, spaces or a last s, so "Visit" and "Visits" are one name.
- Each metric key must be unique across the project.

`mb check` checks section order, links, tags and naming. When another metric shares a word of the label, **Use instead** must link at least one of those metrics. **Formula** must link every metric referenced by bare key in the AQL. Name what is not counted in **Left out**, as one line without links, and keep aliases in **Also called**. A name points at one metric, so `mb check` refuses an alias that another visible metric has as its alias, label or key. The same holds between fields. `mb fmt` moves a legacy "Also called ..." sentence from **Definition** into that section.

Metric descriptions support paragraphs, lists, bold text, inline code and links. Self links, headings, raw HTML and images are refused. Link a metric as you link anything else, `[net sales](/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat)`, in the words that fit the sentence. `mb check` refuses an address that names no metric, or the wrong dataset, and suggests the right one. A link keeps the words you wrote when a metric gets a new name. The Catalog shows calculation dependencies and mentions, and filters links by the viewer's access. Where a description is shown as one line, such as the hover on a tile or chart name, a search result, a catalog list or a Markdown export, each link reads as its words. A link to a metric the reader may not see reads as "another metric", in every place. A full description, on a metric's own page and card, links each metric that has a page. One hidden in AML has none, so the words stand there as plain text. Use the complete section and tag rules pinned in your project for the version you run. [Standards](/docs/reference/standards/)

Average order value links both metrics used by its calculation.

```txt
description: '''
  **Definition:** What customers spend on items in one order, on average, before refunds.
  **Question:** Do customers spend more each time they order?
  **Formula:** [Net sales before refunds](/catalog/metrics/ecommerce_sales/total_net_sales_before_refunds_excl_vat) divided by [Orders](/catalog/metrics/ecommerce_sales/number_of_orders).
  **Decision:** Whether a change to baskets or prices was worth keeping.
  **Left out:** shipping, VAT, gift cards, cancelled orders, test orders
  **Watch out:**
  - Refunds are not taken off. It does not fall when an order is sent back.
  **Use instead:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): how many items customers buy at a time
  - [Item price](/catalog/metrics/ecommerce_sales/average_sales_price_excl_vat): the price of one item
  **When it moves:**
  - [Items per order](/catalog/metrics/ecommerce_sales/average_number_of_items_per_order): same way, more items in the basket lift it
  **Short name:** Average order value
  **Also called:** AOV, basket size
'''
```

## Name metrics and terms

A metric key says what kind of number it is and what it counts. Use `number_of_orders` for a count, `total_net_sales_excl_vat` for a sum and `average_number_of_items_per_order` for a mean. Place qualifiers for deduction stage, basis, unit and VAT in that order. Money metrics end in `_excl_vat` or `_incl_vat`. Put common abbreviations such as AOV in **Also called**. [Standards](/docs/reference/standards/)

Define a business term on its AML dimension when it has a field, such as `is_cancelled_order` for Cancelled order. Put concepts such as Cohort in `terms/<term_key>.md`. The glossary combines both sources.

## Change a definition or an owner

Edit definitions in git and deploy them after review. Set the metric's owning team with an AML tag and assign a named person through the deployment. The named assignment takes effect without redeploying. [Document metrics and models](/docs/guides/catalog/)
