---
title: Document metrics and models
description: Update metric definitions, assign business owners and publish dbt documentation to the Catalog.
---

Edit metric definitions, glossary terms and model descriptions in your project repository. Assign a named business owner to a metric on the running deployment. Use the Catalog to check what a reader can see before shipping your changes.

## Define or update a metric

Start with the dataset in `semantic/datasets/`. The dataset declares which models and dimensions the metric can use. If you need a new source field, add it to the dbt model under `transform/models/` and expose it in the corresponding AML model under `semantic/models/`. [Metrics](/docs/concepts/metrics/)

For example, open `semantic/datasets/templates/ecommerce/ecommerce_sales.dataset.aml` in a project with the ecommerce template. Find `total_net_sales_excl_vat`. Its AQL reads the order-lines model measure. Its `format` displays euros with two decimal places, and the description explains that refunds count against the original order date.

- Update `definition` for the calculation, `label` for the display name and `format` for the display format. Keep the metric key stable so existing Pages, reports and links keep working.
- Start the description with **Definition**, **Question** and **Formula**, in that order. Add **Left out** and **Watch out** for what a reader could get wrong, **Use instead** for nearby questions, **Short name** for the name pages show, **Also called** for searchable aliases and **Read it by** to recommend dimensions from the dataset. Link a related metric as `[orders](/catalog/metrics/ecommerce_sales/number_of_orders)`. The naming standard lists the supported sections in order. [Standards](/docs/reference/standards/)
- Set the metric's `domain`, `unit`, `tier`, `direction`, `rollup` and, by default, `importance` tags before the declaration. Use `@tag('owner:commercial')` to show the Commercial team. A nested metric domain such as `sales.revenue` groups it under Sales in the Catalog. The dataset's own domain and Cerbos policy govern access. [Access policies](/docs/guides/access-policies/)

If the change moves a number for a closed period, name that metric in the pull request's `expected_changes`. Check the metric over a known period against an independent total that applies the same exclusions.

To add a glossary entry for a field such as `is_cancelled_order`, tag the AML dimension with `@tag('term')` and document its meaning on the dimension. For a concept such as Cohort, use `terms/<term_key>.md` with `name`, `aliases`, `related` and `owner` in frontmatter and the definition in the body. `related` uses `dataset.field` references. `owner` is an email address for the glossary entry. The optional `group` sets the group a page's `glossary` block lists it in. The template's `terms/templates/ecommerce/cohort.md` is a complete example.

Link a term from a metric's description, another term, a guide or a hint with an ordinary Markdown link: `[churned](/catalog/terms/term:churn)` for a term file, `[channel](/catalog/terms/dimension:orders.channel)` for a field. Write the words that fit the sentence. Pointing at the link shows the term's name and the first sentence of its definition, and a click opens its page. In a metric's description, `mb check` refuses a link to a term that does not exist.

The Terms page groups terms as the Metrics page groups metrics. Give a term file `domain: customers.retention`, or a term dimension `@tag('domain:customers.retention')`, and it is listed in the Retention table under Customers, beside the metrics with that domain. The first part must be a domain in `access/domains.yml`; what follows the dot is free. Terms without a `domain` are listed last, under Other. This places a term and never decides access: everyone signed in reads every term file, also one filed under a restricted domain.

### Format a metric's values

A metric's `format` is a subset of Excel's number format. `#,##0`, `0.0%` and `[$€]#,##0.00` show a number. Separate up to 4 sections with `;`. Without conditions they keep Excel's meaning: positive, negative, zero and text, where `@` stands for the text.

A number shows at most one sign, and it is always the value's own. The format says where the sign goes: the last `+` or `-` before the number, outside quotes, even with text between them. `+"€"#,##0` shows 5 as `+€5` and -5 as `-€5`, never `+€5`. An escaped `\-` there is the sign too. A format that writes no sign puts it before all of its text: `"€"#,##0` shows -5 as `-€5`. The symbol is the locale's own, so a brand in `sv-SE` shows `"€"#,##0` -5 as `−€5`, with the minus sign U+2212. A `+` shows a sign on every value but zero: `+0.0%` shows 0.05 as `+5.0%`, -0.05 as `-5.0%` and 0 as `0.0%`. Without a `+`, only a negative value shows a sign. A negative section shows the number without its sign, so write the sign you want: `#,##0;-#,##0` shows -5 as `-5`, and `#,##0;(#,##0)` as `(5)`. Text before the number stays before it: `#,##0;"minus "#,##0` shows -5 as `minus 5`. Text after it stays whole: `0" - -"` shows -5 as `-5 - -`.

A section can start with one condition, `[<op><number>]` with `=`, `<>`, `<`, `<=`, `>` or `>=`. The first section whose condition matches shows the value, and a last section without a condition catches the rest. A quoted body shows only its text, so a health level 0, 1 or 2 reads as words:

```
format: '[>=2][status:worse]"At risk";[>=1][status:warning]"Watch";[status:better]"Healthy"'
```

With conditions too, a fourth section is for text: `[>=2]"At risk";[>=1]"Watch";"Healthy";@` shows a text value as it is. A change or a gap between two values never shows a label: it takes the first section with no condition and a number, or a plain number. Where an arrow shows the direction, as on a KPI tile, the change shows without a sign; elsewhere it follows the section's sign rules.

A status tag, `[status:better]`, `[status:warning]` or `[status:worse]`, shows the section's text as a chip in that kit colour on KPI tiles and in tables. Put a quote or a `;` inside text with `\`, as in `"say \"hi\""`. `mb check` refuses a format no renderer reads (`semantic.format_invalid`): an unclosed quote, more than 4 sections, a bracket that is no condition, status or currency (Excel colours such as `[Red]` included), a condition on the fourth, text section, or a section no value reaches. The Markdown and MCP exports return raw values with the format beside them.

### Write an introduction to an area

On a Page that uses an `areas` block, edit `semantic/areas/<area>.yml` to customize the card. The file stem matches the first part of a metric domain, such as `sales` in `sales.revenue`. Here is the card used by the sample **How the business works** Page.

```yaml
label: Sales
line: Revenue, orders and price cuts
question: Are we selling more, and what do price cuts and refunds take back?
order: 1
```

The file requires `label` and `question`. Use `line` for a short summary. Cards sort by `order` (default 0), then by label. An optional `metrics` list sets the reading order among equally important metrics in the Page's `metrics` block. Use keys from the same area. Readers see metrics according to their access. [Build Pages and reports](/docs/guides/pages/)

## Assign a business owner

The AML `owner:<team>` tag identifies the owning team and is reviewed in git. The **Business owner** field on a metric starts unassigned. It holds one person per metric and is saved in the deployment's database.

1. Sign in as a person who can query the metric and has `metric/assign_owner` permission. Admins have this assignment permission by default. To delegate it, change `access/policies/metric.yaml` to grant the action to a team lead role for the matching `owner_team` resource attribute.
2. Open **Catalog**, find the metric, and use **Assign business owner**. An admin can pick from the people directory. An authorized lead without directory access enters an email address. The person must have dataset query access. An eligible pending invitation can also be used.
3. Choose **Save business owner**, then **Confirm business owner**. To clear the assignment, choose **No owner** or clear the email field, then save and confirm.

To inspect the assignment through the CLI, use your own sign-in. To change it, obtain a separate `access:write` grant, which lasts up to one hour. The CLI previews the requested write locally with `--dry-run`. The deployment checks permissions and audits the applied change.

```sh
mb owners list ecommerce_sales.total_net_sales_excl_vat --json
mb login --scopes access:write --json
mb owners set ecommerce_sales.total_net_sales_excl_vat analyst@example.com --dry-run --json
mb owners set ecommerce_sales.total_net_sales_excl_vat analyst@example.com --json
```

Use the email of a person in your deployment. To clear the assignment, use `mb owners unset ecommerce_sales.total_net_sales_excl_vat --json`. A signed-in reader with query access can follow the metric from its Catalog page or with `mb follow ecommerce_sales.total_net_sales_excl_vat --json`. Read the metrics you own or follow with `mb metric mine --json`. [CLI reference](/docs/reference/cli/commands/#mb-metric-mine)

## Publish dbt model and column descriptions

Edit the YAML that already declares the model, beside its SQL in `transform/models/`. In the ecommerce example, open `transform/models/templates/ecommerce/base_packages/orders_base/marts/marts.yml` and locate `fct_orders_base__order_lines`.

- Write the model description for a reader choosing a table. State its grain, coverage, business rules and join keys. The example starts with one row per order line and explains how the model treats gift cards, cancelled orders and refunds.
- Document each column's meaning, units, relevant categories and what a null represents. For example, the model's `order_created_date` is the UTC day the order was placed. Edit the existing entry and retain its type, metadata and tests. [Standards](/docs/reference/standards/)

Open **Catalog → dbt models**, select the model and check **Documentation**, **Columns** and **Lineage**. The catalog job reads the project model and column descriptions from dbt artifacts. Catalog access follows the contributing datasets' policies.

SQL and row previews are separate opt-ins on a private deployment:

| Task | Configuration and access |
|---|---|
| Link to the SQL file on GitHub | Set `source_repository: owner/repository` in `stack.yml`. Push the commit before building. The signed-in reader needs describe access to every contributing dataset and GitHub access to the repository. |
| Show SQL in the Catalog | Set `publish_model_sql: true` in `stack.yml`. For compiled SQL, also set `publish_compiled_model_sql: true` and `config.meta.publish_compiled_sql: true` in the dbt model. Both stack switches default to false. The catalog checks the source and declared dependencies before publishing. Row-scoped models are ineligible. |
| Show a sample of rows of every dbt model | Set `publish_model_previews: true` in `stack.yml`. Each model shows the first 12 documented fields, masked by policy tag for each reader. Tag personal data first: an untagged field shows its real values. A model no dataset uses has no preview. |
| Choose the sampled fields | Add reviewed column names to `model_previews` in `stack.yml`, keyed by dbt model name. For raw tables use `raw_previews`, keyed by physical `schema.table` with columns documented in the dbt source. A fresh catalog capture contains up to 50 rows. The reader must be able to query the contributing datasets without row restrictions. |

For example, an ecommerce project can opt in to a model preview with these columns:

```yaml
model_previews:
  fct_orders_base__orders: [order_created_date, sales_channel, financial_status]
```

A model's dbt test failure counts and messages need the same query access but no preview: the catalog stores the dataset scope for every tested model. Review field values before enabling a preview. Personal data and private fields are ineligible, and free-form text can contain sensitive values. The model's **Preview** tab shows the capture and timestamp. The **SQL** tab shows the available source and compilation. Use `mb model preview fct_orders_base__orders --json` or `mb model sql fct_orders_base__orders --json` to inspect the published material. [Core and projects](/docs/concepts/core-and-projects/)

## Check a model's dbt tests

Every `dbt build` runs the tests your project declares. The catalog keeps each result, so a reader can see which tests guard a model and whether they pass.

Open **Catalog → dbt models**, select a model and open **Tests**. Model-level tests come first, then one group per column. Each row shows the test, its severity, its status in the latest and the served build, a short history and the time of the last run in UTC. The header of the model page sums up the results. The **Columns** tab shows a chip such as `unique ✓` under each tested column.

The latest build and the served build can differ. A failing test with severity `error` stops publishing, so readers keep querying the last build that passed. A failing `warn` test does not stop it.

The latest build is the newest run that built the model, whatever tests it ran. A build that ran none of the model's tests says "The latest build ran no tests of this model", and an older failure stays in the history rather than reading as latest. The served build is shown whenever the marts serve a known run, with zero counts when that run recorded nothing for the model. The time of the latest build is when its dbt build step ended.

For example, `fct_orders` has 18 tests. The 14:00 build failed the `relationships` test from `customer_id` to `dim_customers` with 37 failing rows. Publishing stopped, so the marts still serve the 13:00 build, where every test passed. The header says "1 failing in the latest build · served build passed". In **Tests**, the failing test sits under `customer_id`, and its history is red for the last two runs.

Everyone who can see the model sees each test and whether it passed. Failure counts, dbt's message and the test's arguments can reveal data. They need query access to every dataset the test reads, without row restrictions. For a `relationships` test that includes the model it points to. Tests on personal data, singular tests and generic tests other than dbt's own `unique`, `not_null`, `accepted_values` and `relationships` only show their status, since nothing in the catalog proves which fields they read. That includes your project's own generic tests and package tests such as `dbt_utils`. A reader without that access sees that the test failed, but not how many rows failed.

Select a test's name, or anywhere on its row, to fold it out. A test that failed or warned in the latest build starts open. The folded-out test shows:

- its description, from `description:` on the test in its yml, or, with `publish_model_sql: true`, from a `{# comment #}` at the top of a singular test's SQL file (with it off the comment is not published, so use `description:` in yml);
- what it checks in one sentence, the model and column it tests, its type and what its severity does;
- the latest run: its status and time, and for a reader with the access above, how many rows failed and dbt's message;
- its SQL, where the project publishes it.

The catalog keeps how many rows failed, not the rows. Run the test's SQL against the warehouse to see them. A description is shown to everyone who sees the test, whether or not SQL is published, so keep data values out of it.

A test's SQL follows the model SQL settings in `stack.yml`. With `publish_model_sql: true`, a singular test whose SQL is plain SQL with `ref()` and `source()`, after the comment that describes it, shows its dbt code. A test that calls `config()` in its file publishes none: set its severity in yml. Its compiled SQL also needs `publish_compiled_model_sql: true` and `meta: {publish_compiled_sql: true}` in the test's config. A generic test's dbt code is a macro call, so the catalog publishes none for it; the fold-out says what it checks instead. A reader sees a test's SQL only when they may see every dataset behind the model and the models the test reads, none with row restrictions, and the SQL names no column whose values are hidden from them.

Agents and scripts get the same answer from the command line:

```sh
mb model tests fct_orders --json
mb model tests fct_orders --failing
mb model tests fct_orders --sql
```

`--failing` keeps the tests that fail or error in the latest build. `--sql` prints each test's published SQL under it. `--json` prints every count, status, description and published SQL as one document.

## Preview a change locally

1. Run `mb check --json` from the project root.
2. Run `mb dev up --json` to rebuild the local images and start the stack. Add `--core /absolute/path/to/metrics-book` when building from a core checkout. On first start, follow the initial chain with `mb dev logs jobs`. For an existing stack, use `mb dev run catalog --wait --json` for documentation-only changes, or `mb dev run chain --wait --json` if the model's data or schema changed.
3. Open the preview URL from `mb dev up` and sign in. Read the metric, glossary entry or model in the Catalog. The commands below inspect that same deployment. Replace `PREVIEW_URL` with its URL and sign in to that deployment. [Quickstart](/docs/quickstart/)

```sh
mb login --url PREVIEW_URL --json
mb metric ecommerce_sales.total_net_sales_excl_vat --url PREVIEW_URL --json
mb term Cohort --url PREVIEW_URL --json
mb lineage metric:ecommerce_sales.total_net_sales_excl_vat --url PREVIEW_URL --json
```

Verify the change with a reader who has the intended dataset access. Catalog discovery uses dataset `describe` permission. Reading metric values and samples requires `query`. Once the preview passes, open a project pull request and deploy the reviewed version. [Access policies](/docs/guides/access-policies/)
