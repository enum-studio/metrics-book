---
title: Build Pages and team navigation
description: Create a dashboard or guide, arrange its blocks, link it in team navigation and preview it with governed data.
---

A Page is a YAML file under `pages/`. Use it for a dashboard, a reading guide, or the detail view a reader opens from a table row. Put shared filters and sidebar groups in `shell.yml`. Both files travel with your project in Git.

## Create a dashboard

These examples use the metrics and actions installed by the [ecommerce template](/docs/guides/templates/). Run the commands at your project root.

```sh
mb page add sales/overview --title "Sales overview" --dry-run --json
mb page add sales/overview --title "Sales overview"
mb blocks list --json
```

The first command shows the proposed file. The second writes `pages/sales/overview.yml` with an empty section. Replace its contents with this dashboard.

```yaml
page: Sales overview
subtitle: Net sales and order volume for the selected period.
filters: [period, compare]
sections:
  - title: Sales and orders
    blocks:
      - kpi_tiles:
          metrics: [total_net_sales_excl_vat, number_of_orders]
  - title: Sales over time
    blocks:
      - trend:
          metrics: [total_net_sales_excl_vat]
          grain: month
```

The page path is `sales/overview`. A signed-in reader can open it at `/pages/sales/overview` after deploying it. Run `mb page list --json` to list your local page paths, kinds, entity parameters and export formats. Run `mb check` to validate definitions and references.

## Model a what-if

A `scenario` block keeps a what-if on the page instead of in a spreadsheet. It reads governed numbers through the page read, under the page's filters and row rules, and works its formulas out in the browser. Its outputs are labelled **Modelled**, and each output's formula opens on demand.

```yaml
- scenario:
    series:
      by: dim_ecommerce_high_level__dates.calendar_date      # one row per day, ascending
      metrics: [total_net_sales_excl_vat, number_of_orders]  # bare metrics of one dataset
    inputs:
      - {name: price_change, label: Price change, format: "0%", default: 0, min: -0.5, max: 0.5, step: 0.01}
      - {name: elasticity, label: Orders lost per point of price, format: "0.0", default: 1.5, min: 0, step: 0.1}
      - {name: order_value, label: Average order value, format: currency, default: {metric: average_order_value_excl_vat}}
    scenarios:
      - {name: cut, label: Five percent off, inputs: {price_change: -0.05}}
      - {name: base, label: Base}
      - {name: rise, label: Five percent up, inputs: {price_change: 0.05}}
    rows:
      orders_modelled: number_of_orders * max(0, 1 - price_change * elasticity)
      net_sales_modelled: orders_modelled * order_value * (1 + price_change)
    outputs:
      - {name: modelled_net_sales, label: Modelled net sales, format: currency, formula: "sum(net_sales_modelled)"}
      - {name: modelled_orders, label: Modelled orders, format: "#,##0", formula: "sum(orders_modelled)"}
      - {name: net_sales_change, label: Change in net sales, format: currency, formula: "modelled_net_sales - sum(total_net_sales_excl_vat)"}
    chart: {lines: [total_net_sales_excl_vat], scenario_line: net_sales_modelled}
```

- A formula uses numbers, declared names, `+ - * /`, parentheses, unary minus and comparisons (`< <= > >= == !=`) that give 1 or 0. Row functions are `min(a, b, ...)`, `max(a, b, ...)`, `abs(x)`, `round(x, n)` and `if(condition, then, else)`. `round` rounds halves away from zero, so `round(-2.5, 0)` is -3.
- Outputs alone aggregate a row or series metric: `sum(x)`, `avg(x)`, `min(x)`, `max(x)` and `count()`. `sum`, `avg`, `min` and `max` leave out rows with no value, as SQL does. `count()` counts every row, including rows with no value, so `sum(x) / count()` differs from `avg(x)` when values are missing.
- A row reads series metrics, inputs and the rows above it. An output reads inputs and the outputs above it. Inputs, rows and outputs share one namespace and never reuse a series metric's name.
- Division by zero or a missing value shows **No value**, never an error or infinity. A formula is at most 500 characters and nests at most 32 levels.
- A reader's edits stay in the page address under `scenario.<section>.<block>.<scenario>.<input>`, so a link shares them. A value from a link is brought within the input's `min`, `max` and `step`. **Reset** puts the declared values back. Nothing is written: a scenario to keep goes in the page file.
- `series.max_rows` defaults to 5,000 and accepts 1 to 20,000. An anonymous reader of a public demo gets at most 2,000 rows, as a table does. Above the cap the block draws nothing and says the range holds more rows than it works out.
- `max_steps` bounds the block's work: `series.max_rows` × scenarios × the steps of one row, which are the nodes of every row formula plus one for each aggregate an output works over the rows. It defaults to 5,000,000 and accepts 1 to 20,000,000. The browser and the API refuse a block over it instead of working it out.
- The Markdown export and the MCP tool `get_page` show the inputs, the formulas and every output for each scenario at the defaults, each value in its declared format.

- `max_scenario_steps` sits at the top of the page file and bounds all of the page's scenario blocks together: the sum of each block's `series.max_rows` × scenarios × steps a row. It defaults to 15,000,000 and accepts 1 to 20,000,000, so twenty blocks that each pass their own `max_steps` cannot hold up an export. The Markdown export and `get_page` refuse the blocks past it and show the rest.

`mb check` refuses a formula that does not parse or reads an undeclared name with `pages.scenario_formula`, naming the nearest declared name or a formula that parses. It refuses a series that no single dataset answers with `pages.scenario_dataset`, and a block that may take more steps than `max_steps` with `pages.scenario_steps`, naming the `series.max_rows` that fits, and a page whose scenario blocks together may take more than `max_scenario_steps` with `pages.scenario_page_steps`, naming the setting that fits.

## Arrange sections, filters and exports

Sections and blocks appear in file order. A section has a `blocks` list and can have a `title`. Blocks can specify `width: full`, `half` or `third`. Full is the default. Below 1024 px the layout stacks into one column.

- For a dashboard, use `kpi_tiles`, `trend`, `table`, `alerts` or `notice`. Trend blocks can show day, week or month grain. A trend with `grain` and `window: 13` draws the 13 steps that end where the page's period ends, so a monthly trend has a line under month to date. A month trend compares with the same months last year. Table rows can link to an entity Page, expose actions and include the latest record or a record count.
- For a guide, set `kind: guide` and combine `prose`, `areas`, `metrics`, `metric_card`, `metric_list`, `equation`, `naming` or `glossary`. The default kind is `dashboard`.
- For entity details, use `statement` to show a display label and `records` to show attached notes and their history.
- For a what-if, use `scenario`: a reader edits declared inputs and the block works declared formulas out over a governed series, side by side for each scenario. See [Model a what-if](#model-a-what-if).
- For a custom chart, add `draw: step_chart` to a supported built-in block and create `blocks/step_chart.js`. The script draws the data supplied by that block. For SDK queries, use a `custom` block with `script` and an explicit `datasets` list. The frame receives `Anfra.block` and `Anfra.theme`. The host checks reads and only bridges actions declared on that Page.

Use `mb blocks list --json` for each block's inputs and examples. The ecommerce project draws a trend with `draw: step_chart` in `pages/management/overview.yml`. It combines reading blocks in `pages/guides/how-the-shop-makes-money.yml`.

Pages inherit all the filters declared in `shell.yml`. Set `filters: [period, compare]` to select two, or `filters: []` to give a guide no filter controls. A fresh project defaults to `month_to_date` and `prior_period`. The ecommerce example sets `year_to_date` and `prior_year` and adds a channel dimension filter. Add shared dimension filters with their fully qualified semantic dimension, for example `{name: channel, dimension: fct_orders_base__orders.channel}`.

Present mode, Markdown, PDF, PowerPoint and table CSV are available by default. Set `exports` or `csv` in `shell.yml` for project defaults, then override them on individual Pages. Blocks can opt out of formats enabled on the Page. Tables have their own `csv` switch. The reader's permissions apply to exported data.

## Add a sidebar group

Add a group under the existing `groups` key in `shell.yml`. In the ecommerce example, append `{name: Sales, teams: [sales_viewer], pages: [sales/overview]}` after the template's closing comment and before the closing bracket of the list. In a fresh project, replace `groups: []` with the following.

```yaml
groups:
  - name: Sales
    teams: [sales_viewer]
    pages: [sales/overview]
```

Groups without `teams` appear under every team selection. The team switcher filters groups using their `teams` names. Its choices include team names attached to visible groups and curated homes available to the reader. Use `{page: sales/overview, badge: number_of_orders}` as a group entry to show a metric count when the reader can query it. The Page's `audience` controls who can open it under the default Page policy. It defaults to `everyone`. Set `audience: [sales_viewer]` to restrict it to that role and admins. Dataset and row permissions still apply to each read. See [access policies](/docs/guides/access-policies/).

Name the icon in front of a page with `icon`, as in `{page: sales/overview, icon: circle-dollar-sign, badge: number_of_orders}`. The value is a [lucide](https://lucide.dev/icons) icon name in kebab-case. The sidebar and the home draw only the curated set in `apps/cli/src/metrics_book/assets/shell_icons.json`, and `mb check` refuses another name with `pages.unknown_icon` and the nearest allowed names. A page without `icon` keeps the icon guessed from its path. Sub pages and guides keep theirs.

Use `{app: goals}` as a group entry to link the Goals page, as the ecommerce template does after `management/overview`. It is an app screen, not a page file, so it has no `pages/` definition. The sidebar shows it only while a goal plan (`goals/<year>.yml`) is deployed and hides it otherwise.

## Choose the home's key numbers

The home leads with key numbers: one tile per metric, with its value, its change on last year and a trend. Name them under `home` in `shell.yml`, as `dataset.metric`, in the order they show, at most 8. The ecommerce template leads with net sales, expected contribution profit, orders and average order value.

```yaml
home:
  metrics:
    - ecommerce_sales.total_net_sales_excl_vat
    - ecommerce_profit.total_expected_contribution_profit_excl_vat
```

A reader sees only the metrics their access lets them see, and a person who has pinned a metric sees their pins instead. Without `home`, the home shows the project's `tier:north_star` metrics. `mb check` refuses a metric the catalog does not list, a repeat and more than 8, and suggests the nearest metric name.

## Choose what the web app serves

An optional `ui` block in `shell.yml` says which screens the web app serves and where a link goes when our screen for it is off. Every key is optional, and a project without `ui` serves everything.

```yaml
ui:
  enabled: true # false serves no screens; the API, MCP and docs stay
  sections:
    off: [goals, admin] # home, catalog, search, inbox, goals, saved, questions, reports, pages, book, settings, admin
  links:
    metric: https://portal.example.com/metrics/{dataset}/{name}
    question: null # no link at all
```

Link kinds are `metric` ({dataset}, {name}), `dataset`, `term` and `model` ({name}), `report` and `page` ({path}) and `question` ({id}). A template is an absolute `https` URL that uses exactly its kind's placeholders, or `null`. `mb check` refuses an unknown section or kind with the nearest name (`shell.section_unknown`, `shell.link_kind_unknown`), `sections` with `enabled: false` (`shell.sections_without_ui`), and a bad template (`shell.link_placeholder`, `shell.link_not_https`). Groups and home may name a section that is off: our web app hides those entries, and a custom frontend still reads them. A link whose section is off and has no template goes out with no link. `GET /api/v1/shell` returns the compiled block as `ui`. [Build your own frontend](/docs/guides/build-your-own-frontend/) covers `mb shell`, links and the contract.

## Curate a team's home

An admin can add a Page to a team's shortcuts as soon as it is deployed. Open **Team homes** in **Settings** or from **People**, select the team role and enter a **Heading**. Choose **Page** under **Item kind**, enter `sales/overview` in **Target**, then select **Add item**. Use **Up** and **Down** to order links and **Save** to apply the change. You can also pin areas, metrics and HTML reports. Link to an entity Page from its table using the row's key. If another admin saves first, use **Reload team** before saving.

A curated home can hold up to 50 items. It resolves links using the current reader's access. Use **View as** in **People** to check what the team member sees under Your team on their home and in the sidebar. The CLI can also read a resolved home with `mb curation home --json`. See the [team curation commands](/docs/reference/cli/commands/#curation).

## Let a reader act on a row

In the ecommerce project, open **Orders** under **Operational**. Its table in `pages/operations/orders.yml` has `link: operations/[order]` and lists `add_order_note` under `actions`. The row opens `pages/operations/[order].yml` using the stable order key. The detail Page's `statement` shows the human-readable order number and its `records` block displays note history.

To build a similar flow, put the record type and its stable key in `records/TYPE.yml`. Declare the form fields, role list and record target in `actions/NAME.yml`. Set `confirm: true` to ask for confirmation when the reader submits the form. It defaults to false. Reference that action by file stem in the Page. The caller needs the action's role and the required entity data and record access. The ecommerce action is available to `admin` and `sales_viewer` with the required access. Open a sample order and use the last segment of its Page URL, decoded as needed, in place of `ORDER_KEY` below.

```sh
mb actions list --json
mb actions run add_order_note --entity-key ORDER_KEY --field "note=Check fulfillment status" --dry-run --json
```

Dry-run applies server authorization and input checks and writes a dry-run audit entry. Submitting the real action writes the note to the operational database. To queue a request to an external system, use `target: {connection: NAME, operation: OPERATION}`. Define the HTTPS origin, secret names and allowed operation, method and path in `connections/NAME.yml`. Use `mb actions run --help` for the action inputs. For an external action, the operator provisions the declared secrets and activates delivery for the deployment. See [deployment preparation](/docs/deploy/#project-step-5).

## Preview a change and check what readers get

1. Run `mb check`, then `mb dev up --core /absolute/path/to/metrics-book --json` to build and start the development stack with your edits. Open the returned web preview URL and test the Page with sample data. [Run the stack from source](/docs/guides/one-vm/#try-it-before-deployment)
2. Run `mb dev run chain --wait --json` to refresh stored previews after the build if the first chain is already complete. Jobs render light and dark PNGs when the `report_preview` account is configured and can read the Page and the requested data.
3. Replace `PREVIEW_URL` with the web preview URL. Sign in with `mb login --url PREVIEW_URL --json` using an eligible role. Run `mb page preview sales/overview --png --theme dark --out sales-overview.png --url PREVIEW_URL --json`. The response names `rendered_at` and `git_sha` so you can check which build produced the image.
4. Compare the live Page against `mb page export sales/overview --markdown --out sales-overview.md --url PREVIEW_URL --json`. Use `--pdf` or `--pptx` for those files. Add repeated `--filter name=value` options or `--parameter KEY` for an entity Page. Keep files with warehouse data private.

## Build a custom HTML report

An anfra Data App is an HTML report under `semantic/apps/`. List it in the nearest `_meta.yaml` with its name, order, audience and owner. Add a nonempty description in the HTML head. Use `mb help reports` for the SDK, metadata and palette rules, then run `mb fmt` and `mb check`. The check compiles the report's declared queries and filters. After deployment, `mb reports list --json` lists reports your credential can see. `mb reports preview PATH --theme dark --out report.png --json` downloads a stored PNG for an eligible audience role. Use the report path including `.html`. See [report interactions](/docs/concepts/report-interactions/).
