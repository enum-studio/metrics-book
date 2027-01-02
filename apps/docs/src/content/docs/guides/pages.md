---
title: Build Pages and team navigation
description: Create a data app or guide, arrange its blocks, link it in team navigation and preview it with governed data.
---

A Page is a YAML file under `pages/`. Use it for a [data app](/docs/features/data-apps/), a reading guide, or the detail view a reader opens from a table row. Put shared filters and sidebar groups in `shell.yml`. Both files travel with your project in Git.

## Create a data app

These examples use the metrics and actions installed by the [ecommerce template](/docs/guides/templates/). Run the commands at your project root.

```sh
mb page add sales/overview --title "Sales overview" \
  --question "Are sales on track this month?" \
  --decision "Which market needs a closer look." \
  --action "The market owner explains the gap at the weekly meeting." --dry-run
mb page add sales/overview --title "Sales overview" \
  --question "Are sales on track this month?" \
  --decision "Which market needs a closer look." \
  --action "The market owner explains the gap at the weekly meeting."
mb blocks list --json
```

The first command shows the proposed file. The second writes `pages/sales/overview.yml` with an empty section. Replace its contents with this data app.

```yaml
page: Sales overview
subtitle: Net sales and order volume for the selected period.
about:
  - question: Are sales on track this month?
    decision: Which market needs a closer look.
    action: The market owner explains the gap at the weekly meeting.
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

## Say what the report is for

`about:` holds one row per question the page answers, at most four. Each row has a `question`, a `decision` and an `action`, each one line of plain text of at most 500 characters. `mb page add` asks for them and refuses without them. `mb check` warns with `pages.about_missing` about a page that leaves one out, and the [quality score](/docs/guides/conventions/#documentation-templates-for-the-quality-score) counts it. Anyone who may open the page may read its `about:`, so keep restricted figures out of it.

The page itself shows none of this text. The (?) beside its title opens a panel with the answers, the page's own `hint:`, the questions its charts and tables answer under their titles, the metrics on the page with one line each, and the day the data runs through. Search finds a report by its question, decision or action as well as by its title, also one that `shell.yml` does not list, for everyone who may open it. An agent reads the same: `get_page` lists each page's questions under `purpose` and returns all its answers under `about`. An exported file, a print, a preview and Present leave them out.

A guide has no `about:`. A sub page without one takes its parent's. To ask for something else, such as the meeting a report belongs to, add a section to the `page` template in [`conventions.yml`](/docs/guides/conventions/#documentation-templates-for-the-quality-score) and answer it with `mb page add --answer agenda_item="Monday meeting"`.

## Say what each block answers

A block that shows data takes `title` and `about:` too, so that search finds the
block itself and an agent knows what each part is for. These are `kpi_tiles`,
`trend`, `table`, `pivot`, `map`, `waterfall`, `bridge`, `drivers`,
`statement`, `profit_and_loss`, `metric_card` and `custom`. The other blocks
refuse both keys.

```yaml
- table:
    title: Returns by reason
    about:
      - question: Why are customers sending things back?
      - question: What is the most common return reason?
    rows: fct_returns.return_reason
    columns: [return_rate_value]
```

| Key | Rule |
|---|---|
| `title` | 1 to 32 characters on one line. A small heading above the block, the same whatever draws it. A drawing that shows nothing, such as an empty table on paper, gets none. A `custom` block's frame always stands, so its title stays: its author decides what an empty drawing shows |
| `about` | 1 or more rows, at most 5 with a question |
| `question` | 1 to 200 characters on one line, ending with `?` |
| `opens` in a row with a question | `{split: <dimension>}`, one of the dimensions in the table's `rows` list, where the answer needs that button. A period is never named |
| any other key in a row | a [documentation section for blocks](/docs/guides/conventions/#what-a-block-documents), one line of at most 500 characters |

A title is your choice, block by block. With one, readers and search both see the block's name. Without one, search still finds the block by its questions and metrics. `mb check` warns where a
section holds several blocks and one has no title; a project that wants none lists
`pages.block_title_missing` under `off:` in `conventions.yml`, or names one page
under `exceptions:`.

Write what a colleague would type rather than the metric's name, only what the block answers as it opens or after one of its own buttons, and no figure. Ask only for what a reader can see in the block: a share per country answers who buys the largest share, not who buys most, and two costs drawn as one line answer for the line, not for one of them. Another word for a metric or a value, such as Facebook for Meta, belongs in the definition. It means the same thing, not a part of it: an iPad is one kind of tablet. Leave `title` out where the section's title already names the block. An agent may draft a block's questions for a person to review, and never makes up a `decision` or an `action`.

Everyone who may open a page can read its title and its sections' titles, whatever figures of it they get. Put no limited figure's name or value in either.

To see whether search can tell your blocks apart, try the questions on `mb dev` before the pull request:

```bash
mb quality --questions --url <mb dev address>
```

Sign in there with `mb login` as someone who sees every page. For each question it says where its own block came, or that it is not in the top 5. It asks no deployed stack.

A table that offers several `rows` often answers a question only after one
press, and a question per button and column: average order value by country is
one, and the same by new or returning customer another. Write the ones a reader
would ask, and name the press:

```yaml
- table:
    about:
      - question: Which brands come back most?
        opens: { split: products.brand }
    rows: [products.category, products.brand]
    columns: [return_rate_value]
```

`mb check` refuses a split the table does not offer
(`pages.about_opens_not_offered`). A search hit for that question carries
`opens: {split, key}`, where `key` is the name the choice goes by in `filters`
and the page's address. A reader who is not offered the split gets the block
without its words, and so without `opens`.

`get_page` and the Markdown export head each block with its `title` and list
what its `about:` says under it, so an agent knows what each part is for.

Nothing is required by default, and a project without these keys still passes. `mb check` warns about:

| Code | When |
|---|---|
| `pages.block_about_missing` | a block leaves out a section that is asked for. It refuses for a `required` section |
| `pages.block_question_repeated` | two blocks of the project hold the same question, ignoring case and punctuation |
| `pages.block_title_repeated` | two blocks of a page share a `title` |
| `pages.block_title_missing` | a section holds several data blocks and one has no `title`. `kpi_tiles` blocks that share one row take none: the section's title names them, and a title would start a row of its own |
| `pages.block_question_stale` | what a block shows changed since the merge base with `main`, and its questions did not: its metrics, datasets, columns, table rows or map points |
| `pages.block_questions_not_compared` | that comparison could not be made, as in a shallow checkout |

A guide is asked nothing. A sub page's blocks are its own and take nothing from the parent. Whoever may see a block whole may read its words, so keep restricted figures out of them.

## Arrange sections, filters and exports

Sections and blocks appear in file order. A section has a `blocks` list and can have a `title`. Blocks can specify `width: full`, `half`, `third` or `two_thirds`. Full is the default. Below 1024 px the layout stacks into one column. From 1024 px wide on a screen, blocks side by side in one row share a height: their cards reach the row's foot, a tile's weekly line sits at its tile's foot, and a `notice` keeps its own height. A drawing beside a taller block grows to the row's height, with its `height` as the least; a PDF and a print keep each block's own height.

- For a data app, use `kpi_tiles`, `trend`, `table`, `map`, `alerts` or `notice`. Trend blocks can show day, week or month grain. A trend with `grain` and `window: 13` draws the 13 steps that end where the page's period ends, so a monthly trend has a line under month to date. A month trend compares with the same months last year. Every point compares with its own day, week or month, so a metric whose history is shorter than the comparison shows no value for the steps before it starts, and a step without rows is a gap. A drawing script gets one comparison point for each of the trend's points. Table rows can link to an entity Page, expose actions and include the latest record or a record count. A table can show a display `label` such as a customer's name in its first column while the stable key still links the row, open sorted with `sort` and `direction`, and read from a named `dataset` when several hold its rows. Text and date metrics show as text, and each table keeps its own search, sort and page. Rows with no value in the sorted column come last in both directions. A narrow block hides columns that do not fit, the last ones first, so put the ones that matter most first; on a phone each row is a card with every value. A table can also [join columns from several datasets and end with a Total row](#join-datasets-in-a-table).
- A reader can draw a trend by day, week, month, quarter or year with the menu beside Chart and Table. It offers the steps that give the chart 3 to 120 points, and the page opens on yours. Where the period gives your step fewer than 3 points, such as "Last 7 days" by month, the chart opens on the finest step in its menu instead and compares as the page does; yours stays in the menu. A chart with a `window` keeps its step, as does one with `grain_switch: false` or `draw`. A chart with a `window` keeps its stretch of time, and one you draw by month compares with last year at every step. A chart of days drawn by week compares with whole weeks earlier, so every week meets one with as many days. Nothing is read until a reader picks a step; then that chart alone is read again. The step stands in the address as `trend.net_sales.grain=week`, named by the chart's first metric, so it stays with its chart when you move a section. Charts that share a first metric are numbered from the top, the second `trend.net_sales.2.grain`: put one above the other and they trade names, so give each chart its own first metric where you can. A copied link, a saved view and an export therefore show the same chart. Agents pass the same key, as `--filter trend.net_sales.grain=week` on `mb page export` and `mb pages plan` or in the `filters` of `get_page`; a step the chart does not offer, or a name no chart has, is refused with `pages.grain_not_offered`, which lists the ones that work. On the page, such a step is ignored. Where a metric means nothing by day, such as a monthly target, set its `grain: month` in `semantic/metric_values.yml`. That setting does two things: the metric's own page opens by month, and the menu of every chart that holds the metric starts at month. It counts the same when the dataset or the file's `defaults` sets it, and it never takes away the step you set on the chart. `grain_switch: false` on a trend takes the menu away, and a trend with `draw` has none.
- Use `app` to hold a view of an app with its own backend, such as `- app: {view: purchasing.order_timeline, height: 400}`. The app draws it in a frame on its own origin, and no file holds it. See [Put a view on a page](/docs/guides/apps-with-a-backend/#put-a-view-on-a-page).
- A reader can open a `trend`, `table`, `pivot` or `profit_and_loss` block over the page with View large. It shows all the block's columns, opens with the numbers already on the page and needs no setting.
- An amount or a count in a `table` or `pivot` is short, at three significant digits, when its column reaches 10,000: `AED 9.03M`, `AED 678K`, `AED 9.87K`. The column's largest row decides for all of it. The Total and the change follow their own column's rows, so a large Total never shortens small rows, and a number under 1,000 stands in full. A rate, a ratio, a duration, an average, a price per visit and a metric without its `unit:` and `rollup:` tags always stand in full. Sorting uses the full number. It shows on hover, in View large and in Present, and a screen reader says it. A language without a short form for a number's size, such as German below a million, writes it in full. The CSV, PDF, PowerPoint, Markdown and `get_page` always have the full one. This needs no setting, and the short form follows the project's locale. A `profit_and_loss` block, a trend's table view, a waterfall's table and a table drawn by a script, its Total row included, are not shortened.
- A period that is still running includes today so far, and its change compares complete days only. On 10 May, Month to date shows the number for 1 to 10 May. Its change is 1 to 9 May against 1 to 9 May last year, and says "to 9 May". A day is complete once every source behind a number was read after the day ended in the project's time zone (`time_zone` under `brand` in `stack.yml`, UTC without it), so a load at noon does not complete today. When one source is late, only the changes that read it stop earlier. Today compares with nothing. Week, Month, Quarter and Year to date cover the one before while none of their own days is complete, as on their first day. On 1 January, Month to date shows all of December, compared as Last month is. The period chip keeps its name and shows the dates covered. Point at it, or open it, to read why: "January has no complete day yet, so this is December." On a screen narrower than 1280 px, a line under the title says it. `get_page` and every export say the same. Against last year, a whole week meets the week 52 weeks earlier. The last complete day most metrics share decides this for the whole page, so one late source never puts a tile in another month than the rest.
- A number beside its plan covers complete days only. A plan holds all of a day that has just begun, so a block with `plan_variance_of_<metric>`, or with a metric and its `plan_<metric>`, ends the actual, the plan and the gap on the last complete day and says which, such as "to 9 May". In `kpi_tiles` only those tiles end early. Today has no complete day yet: the plan and the gap are empty and the block says so. A table keeps its rows and today's actuals, with only those cells empty; a map, pivot or statement with a plan is empty. The same holds for a block whose own source has brought no day of the period. Months that are over do not change. A block with `period: false` keeps its own days, and none of this needs a setting.
- The last step of a running period is not over, so its number is lower than a whole day, week or month would be. Its tooltip and table row say `to date`, as `get_page` and the Markdown export do, and a tile's line rings that point. Over a period that is over (yesterday, last month, last quarter or last year), charts draw whole weeks and months only, and a chart with a `window` ends on its last whole step. A period that holds no whole step keeps its days and says how many, such as `(2 of 7 days)`. Where days of the period are left out, Metrics Book's own charts, `get_page` and the Markdown export say which days they hold, and a `draw` script's chart does not; a tile's number still counts the whole period. A line is solid to its end: dashes mean the comparison and dots a plan. None of this needs a setting.
- To let a reader split key numbers without leaving the page, add `breakdown` to `kpi_tiles`. The section then shows one Show breakdowns button, and every tile unfolds into its number per value. Name a breakdown the metric offers in `semantic/metric_values.yml`, the same one its own page splits by: the field is named there once, and `mb check` refuses a tile whose metric does not offer it. Counts and amounts that add up show as one bar with each part's share, a rate as a meter with a mark at 100%, and anything else, such as a cost per visit or a rate that stays under 20%, as dots on one line. A value keeps its place and colour on every tile of a block. `value_order` in `metric_values.yml` sets the first ones for every page; the rest follow A to Z, and after eight the tile says how many more there are. The same order places a pivot's rows and columns, and the rows of a table while it is sorted by that field in its first column, also in the Markdown export, PDF and PowerPoint. A reader who sorts by another column gets that sort. A CSV keeps the query's own order. The order is sent with the page as written, so `mb check` refuses one over a field that carries a policy tag, and a tile over a dataset with row rules comes without it, for every reader. Nothing is read until a reader presses the button, so a page opens as fast as without it. A metric can name a breakdown of its own, or `none` to stay as it is, and the block's `title` is a small heading above its tiles. What the tiles mean goes in its `hint`. The Markdown export and `get_page` write each breakdown as a table; PDF and PowerPoint show the tiles folded.

  ```yaml
  - kpi_tiles:
      title: Sales
      breakdown: channel
      metrics:
        - total_net_sales_excl_vat
        - number_of_orders
        - { metric: return_rate_items, breakdown: category }
  ```

  ```yaml
  # semantic/metric_values.yml
  value_order:
    fct_orders_base__orders.channel: [web, app, store]
  ```

- `value_order` also sets the order and the colours of a map's categories. Where a field's values are states, `value_tones` in the same file says what each one means, `bad`, `watch` or `fine`. Tiles, tables, pivots and maps then draw the same red, amber or green mark beside the value's name. The tone decides the colour and `value_order` the place. Leave out a value that is neither, and use tones for states only, such as late, at risk or none left, never for things such as markets or plans: a colour that means nothing teaches readers to ignore it. The three colours come from your palette's own red and green, at lightnesses a colour-blind reader tells apart in light and in dark, and the name always stands beside the mark. `mb check` refuses tones over a field that carries a policy tag, and over a number or a date.

  ```yaml
  # semantic/metric_values.yml
  value_tones:
    dim_orders.payment_state: { overdue: bad, due: watch, paid: fine }
  ```

- A text value stored as a code shows as a name wherever a person reads it: `gift_card` reads Gift Card and `pay_per_use` reads Pay per Use, in tables, pivots, charts, filters, messages and exports. Sorting, colours, addresses, filters, queries and CSV files keep the stored value, and searching a list finds both. A value that is not a lower case code stays as it is, and so do an id, a masked value and a number. A date in a table or pivot reads as a whole date, "7 Sept 2026". Only what a table's rows or a pivot's rows and columns stand for can read as months, "Jan 2026": when they hold at least two different dates and each is the first of a month. Quarters and years read as months there too. True and false read Yes and No. To give a value any other name, up to 40 characters, add `value_names` to `semantic/metric_values.yml`. `mb check` refuses a field that does not exist or is neither text nor true/false, one name for two values of a field, and a field with a policy tag. Where a dataset has row rules its names are not sent, since they would list values a reader may not see, so the codes there read in title case. Everyone else who may query the field gets the whole list, also a value with no rows yet, so do not name a product or a campaign there before it is public.

  ```yaml
  # semantic/metric_values.yml
  value_names:
    dim_products_base__products.product_category:
      gift_card: Gifts & Cards
      tv: TV
  ```

- A reader can read what a value means beside it, on hover and keyboard focus, and on a tap where the value is not itself a link or a filter choice. Write the meaning once, on the dbt column where the value is made, and every dimension that passes the column through shows it. A text value takes one or two sentences of at most 300 characters, keyed by the stored value:

  ```yaml
  # transform/models/.../marts.yml
  - name: fulfillment_status
    meta:
      value_descriptions:
        fulfilled: Every line of the order has shipped.
        partial: Some lines have shipped and the rest are still to go.
  ```

  A dimension that is worked out has no column to read, so it declares its own in `semantic/metric_values.yml` under `value_descriptions` as `model.field: {value: text}`. A dimension that reads a described column and also declares its own is refused with `value_descriptions.two_sources`, and a description over a field with a policy tag with `policy_tags.value_descriptions_tagged`. The text shows in pivot headings, table rows, tile breakdowns, filter lists, `get_page` ("What values mean") and `get_dataset`, never for a hidden field or one a reader's row rules limit.

- To show one value of a field, limit the figure with `where`. A tile, a trend line or a table column takes it, so nobody adds a metric per value. Name a breakdown the metric offers in `semantic/metric_values.yml`, the same names `breakdown` takes, with one value or a list of up to 20 that means any of them. One to three names in a `where` must all hold. Write `true` or `false`, text or a number, as the field is; a date field is refused. `label` is required with `where`, because the number must never read as the whole metric, and it can rename a tile or a trend line on its own.

  ```yaml
  - kpi_tiles:
      metrics:
        - number_of_orders
        - { metric: number_of_orders, where: { channel: web }, label: Web orders }
  - trend:
      metrics:
        - { metric: number_of_orders, where: { channel: [web, app] }, label: Online orders }
  - table:
      rows: dim_products_base__products.product_category
      columns:
        - number_of_orders
        - { metric: number_of_orders, where: { channel: web }, label: Web orders }
      sort: Web orders
  ```

  The filter covers everything the figure shows: its value, comparison, sparkline and breakdown, a trend's earlier line, a table's Total row, the CSV and every export. A limited figure beside the whole metric runs in the same query; only its breakdown, once unfolded, is a query of its own. The (?) on the tile, a line above the trend and the column's description name the governed metric and the filter, such as "Number of orders, filtered to Channel: Web." A print or an export has no (?), so the tile says it there. So do the Markdown export and `get_page`. A tile still links to the metric's own page. In the CSV the column is named after the metric and its filter, such as `number_of_orders_channel_web`. A table's `sort` names a limited column by its label.

  `mb check` refuses a name the metric does not offer (`pages.breakdown_not_offered`), a value that does not fit the field (`pages.where_value`), a tile that unfolds by the field it is limited by (`pages.where_is_breakdown`), a missing label or one that reads as another figure (`pages.figure_label`), and the same figure twice in a table (`pages.figure_repeated`). A reader who sees the field masked, or who reads the dataset under a row rule, gets the page without the figure: neither its label, its values nor the whole metric in its place.

  Upgrade before you use `where`. A browser tab opened before the upgrade does not know it and can show the whole metric's number in a limited table column. Add `where` in a later deploy, after open tabs were reloaded.

- To let a tile's number open the page that lists what it counts, give its metric entry `link:` and the page's path. A press on the number opens that page with the same group as the number; the metric's name still opens its definition. The number looks like a link and names the page when a reader points at it or tabs to it, and wears a small chevron on a phone.

  ```yaml
  - kpi_tiles:
      metrics:
        - metric: members_at_risk
          where: { risk_status: at_risk }
          label: At risk
          link: retention/at-risk
  ```

  The opened page gets every filter it lists. A filter on a `where` field gets the tile's values, and of them only those the reader's own filter on that field keeps. A filter on a field this page also filters gets this page's value. The period and the comparison come along. Every other filter is cleared, so a default cannot narrow the page. While a reader has set a filter that the opened page does not have, the number is no link, because the list would hold more than the number counts. On an entity page, the key goes to the opened page's filter on the parameter's dimension. A `where` and a filter are matched by their field, not their name. A link without `where` is allowed: only the `where` fields are promised to match.

  `mb check` refuses a link to the tile's own page (`pages.link_self`) and one beside `draw` (`pages.link_draw`). A tile that unfolds by a breakdown keeps its link, folded and unfolded, and its parts open nothing. The opened page must list a period filter for a dated metric (`pages.link_period_missing`), a block with `period: false` when the tiles have it, since they count every date (`pages.link_period_differs`), and exactly one filter on each `where` field and on an entity page's parameter (`pages.link_filter_missing`, `pages.link_field_repeated`). A list cannot fill a filter marked `needed: one` (`pages.link_needed_one`), and a needed filter must get a value from the tile or this page (`pages.link_needed_open`). The link names a page of the project (`pages.unknown_page`), not one of the app's own (`pages.reserved_path`), with no entity parameter (`pages.link_parameter`). A reader who may not open the page gets the tile without the link. A file, print, a preview and Present show the number alone.

- On an entity page, some tiles can mean nothing for some entities, such as shipping cost for a product that is downloaded. Give such a tile `applies_when:`, one field of the entity and the list of values the tile applies to.

  ```yaml
  - kpi_tiles:
      metrics:
        - total_net_sales_excl_vat
        - metric: average_shipping_cost
          applies_when: { products.is_shippable: [true] }
  ```

  For a product where the field says otherwise, the tile is left out, and one line under the tiles names it: "Doesn't apply here: Average shipping cost". A tile with a number, also a zero, in the period or the one it is compared with always stays, so a wrong field never hides a figure. A tile also stays, and says "No value", when the field is empty, holds several values, is masked for the reader or could not be read.

  It takes one field and a list. When a tile depends on two things, make one field in the data that says it. The field has one value for each entity and is read with the page's header, so it takes no query of its own on the screen. The page, the PDF, PowerPoint, Markdown and `get_page` follow the same rule.

  A tile a reader may not see is never named in the line. `mb check` refuses a field the entity does not have, one with several values for each entity, a value that does not fit the field, a page without an entity and a block with `draw` (`pages.applies_when`, `pages.unknown_dimension`).

- Use a `waterfall` to show how a balance changed. For example, start with stock on hand, add deliveries and subtract shipments.

  ```yaml
  - waterfall:
      count: closing_stock
      label: Units in stock
      steps:
        - units_received
        - {metric: units_sold, sign: -1, label: Sold}
        - label: Other shipments
          sign: -1
          sum:
            - {metric: units_shipped, where: {channel: wholesale}}
            - units_donated
  ```

  The opening balance is the count on the day before the period. Set `start` to use a different metric on the first day. The closing balance is the count on the last day. Both need a dated balance metric. An additive metric cannot serve as a balance. Use `empty_start: zero` only when an empty opening means zero.

  List one to eight steps. A step can sum two to four metrics. Give each sum or filtered step a label. Use `sign: -1` for a decrease. Set `better` to `up`, `down` or `neither` to colour the comparison. A difference left after all steps appears as Other. Set `rest` to rename it. An unavailable input leaves the corresponding difference unknown.

  Zoomed labels where the scale starts. Choose From zero to see the full bars, or set `scale: zero` to start there. A narrow screen keeps the table. Set `compare: false` to hide the comparison or `completed_days: true` to draw complete days only, without today.

- For a profit and loss statement, use `profit_and_loss`. `lines` lists metrics from the top line down. A line is a metric name, or a metric with a `label`, `sign: -1` for an amount taken off such as a cost, `total: true` for a subtotal of the lines above it, and `base: true` for the line every share is a share of, such as net sales. `lines` under a line nests lines that fold, up to three deep and 40 lines in all; a group with only a `label` shows the sum of its lines. Amounts taken off show as negative, so each column adds down to the bottom line, the last total. The statement has a column per month of the period (`grain: week` for weeks), the period's total, each line's share of the base line and its change on the comparison period, green when it helps the bottom line and red when it hurts it. In a narrow block or on a phone the months give way and the total, share and change stay. A PDF and a PowerPoint keep every month ([wide tables in a file](#export-a-wide-table)). Subtotals show bold over a rule and the bottom line alone on a light tint, so colour means only better or worse. A line with `ratio: true` shows a rate your semantic layer already defines, such as gross margin rate, in its own format, with its change in points; it adds to nothing, so it is never a total or the base. A `section` line opens a part of the statement with a bold heading; `section: ""` draws a plain gap. Rates and sections stand only at the top level. Where `metric_tree.yml` makes a total or a group a sum of other metrics, `mb check` proves the lines add up to it and names the tree's terms when they do not.

  ```yaml
  - profit_and_loss:
      lines:
        - section: Sales and goods
        - metric: total_net_sales_on_order_lines_excl_vat
          label: Net sales on order lines
          base: true
        - metric: total_cost_of_goods_sold_excl_vat
          label: Cost of goods sold
          sign: -1
        - metric: total_gross_profit_excl_vat
          label: Gross profit
          total: true
        - metric: gross_margin_rate
          label: Gross margin
          ratio: true
        - section: Delivery and returns
        - label: Fulfilment and returns
          sign: -1
          lines: [total_order_costs_excl_vat, total_return_costs_excl_vat]
  ```

- To compare one metric across two dimensions, use `pivot`. It puts `rows` down the side and `columns` across the top, both written as `model.field`, and colours each cell by its value. `metrics` lists one to six metrics; the first shows when the page opens and the reader picks the others. One dataset must hold both dimensions and every metric. Name it with `dataset` when several do, and `mb check` names the candidates. `totals: true` adds a total per row, per column and overall, each read as its own query because a rate or a distinct count does not add up. The grid shows 30 columns and 200 rows and scrolls sideways where it is wide. Narrower than 480 px, as on a phone, in a map's panel or in a narrow report column, each row lists its columns' values under its name instead, each beside its column's name and in its colour, so nothing scrolls sideways. It sorts both by label when it holds every row. When the answer has more than 200 rows, the browser reads only the first 200 in the warehouse's row order (not a label sort), and the grid says so; with `totals: true` it still counts every column, without it the column count covers only those rows. The CSV has every cell up to the first 50,000, and the grid says when it stops there. A pivot always sorts by its dimensions, so one whose rows or columns carry a masked tag does not render for a reader who sees that tag masked: the browser shows the refusal and the page export leaves the block out.

  ```yaml
  - pivot:
      rows: fct_orders_base__orders.shipping_country_code
      columns: fct_orders_base__orders.channel
      metrics: [total_net_sales_excl_vat, number_of_orders]
      totals: true
  ```

- A reader can open the rows behind a number on a Page: with the small rows button on a tile, or with a click on a point of a trend or a number in a table or pivot. A table row that links to an entity Page keeps its link. The panel shows the same filters and period, a count and a CSV download, and says so when the rows do not add up to the number. Rows that add nothing, such as order lines without a refund, are left out, and the panel says how many. It needs no setup. Choose its columns under `rows:` in `semantic/metric_values.yml`, one to seven for each model, also from a model each row finds one of. Where one metric needs other columns, give it the same `rows:` under its own name in `metrics:`. `mb metric columns` lists what a model can take. The ids you leave out stay in the CSV, and a name that has an entity Page links to it. Without a choice the columns are the row's key, its date, the value, what the row belongs to, then the fields the model shows, in the order its file lists them: the panel shows the first eight and the CSV all of them. A model needs one `primary_key: true` dimension for its rows to be listed.
- A metric or dimension explains itself. Its name in a table or pivot heading, a profit and loss line, a tile, a trend's buttons or a map's metric menu opens a small box with the governed name and one sentence: the first sentence of the metric's Definition, or the dimension's description. It opens on hover and on keyboard focus. On a phone a tap opens it where the name does nothing else, holding a heading or a button opens it, and a name that links, such as a tile's or a profit and loss line's, opens the metric's page. Nothing marks the name: it changes colour while the pointer is on it. A name without a description opens nothing. Write the description once in the semantic layer, never on the Page. A reader gets it only for what their catalog shows them.
- To explain a number, write a `hint:` on the Page (on a report with `about:` it opens in the panel at the title), on a section with a title, or on a `kpi_tiles`, `trend`, `table`, `pivot`, `map`, `profit_and_loss` or `custom` block. The reader sees a small (?) beside the title, and the text opens on hover, focus or a tap. It takes the same Markdown as `prose`, with links to metrics (`[orders](/catalog/metrics/ecommerce_sales/number_of_orders)`) and terms, and at most 400 characters. The address of a metric's link does not count. An agent reads every hint: `get_page` and the Markdown export print it as a quote under what it explains. A PDF, a PowerPoint, a preview and Present leave it out, since nobody can open it there. A reader who may not see a metric the hint links gets the Page without that hint.

  ```yaml
  sections:
    - title: Retention by months since the first order
      hint: Each row compares customers who have had time to reach that month.
      blocks:
        - table: {rows: cohorts.months_since_first_order, columns: [cohort_retention_rate]}
  ```

  To keep paragraphs off every Page that is not a guide, set `pages: {prose_blocks: guides_only}` in `conventions.yml`. `mb check` then refuses a `prose` block there and suggests a `hint:`.

- For a guide, set `kind: guide` and combine `prose`, `areas`, `metrics`, `metric_card`, `metric_list`, `equation`, `naming` or `glossary`. The default kind is `dashboard`, the file's word for a data app.
- A `prose` text can link to another Page: `[Which products sell?](/pages/products/overview)`. `mb check` refuses a path that is not a Page of the project and suggests the nearest one (`pages.unknown_page`). An entity Page needs a key, so a text cannot link to it. Write the link exactly like that, without a title, a reference or brackets in the words (`pages.link_spelling`). A reader who may not open that Page reads the words without the link, and its path is not sent to them. The same holds for `get_page` and every export.
- For entity details, say who or what it is in the Page's `header:`, and use `records` to show attached notes and their history. Use `statement` on a Page people export as a PDF.
- For a custom chart, add `draw: step_chart` to a supported built-in block and create `blocks/step_chart.js`. The script draws the data supplied by that block. For SDK queries, use a `custom` block with `script` and an explicit `datasets` list. The frame receives `Anfra.theme` from the query engine's SDK, and `Anfra.block` and `mb` from Metrics Book. `mb.action(name, body)` runs an action, `mb.records(type, keys)` reads a type the block lists under `records:`, and `mb.open(key)` opens a Page; `Anfra.block.action` and `Anfra.block.open` still work and do the same. `mb.valueName(value, "orders.channel")` gives the name Pages show for a stored value, for a label in your own drawing; keep the stored value in queries, filters and `mb.open`. `mb.valueOrder("orders.channel")` gives the field's `value_order`, and `mb.valueTone(value, "orders.channel")` says `bad`, `watch` or `fine` where `value_tones` does, so your script never lists the values itself. The host checks reads and only bridges actions declared on that Page.
- A `table` with `draw` always keeps its download menu, its (?) and the large view. When its script listens with `mb.onData(draw)`, the table keeps everything else it has too: its split buttons or segments, search, notes and the Total row stand around the drawing, and a sort control when the table says `sortable: true`, which gets every row the table would list, in its order. A script that never calls `mb.onData` stands alone, as it did before: it sorts and totals its own rows, `mb.choose` refuses it, and nothing of the table repeats what it draws. Its rows come in no set order. Write new scripts to listen, and always for a table with several `rows`, `segments`, `search` or a `breakdown`, whose controls nobody has otherwise. Call `mb.fit()` when the script has drawn, listening or not: a table's frame is otherwise 320 pixels high, so a short drawing leaves empty space below it. A drawing fits from 24 to 2,000 pixels. On a `custom` block, `height` does the same. A script that listens reads the reader's choices in `Anfra.block.chosen`, makes one from a click with `mb.choose(name, value)` (`mb.choose("split", "orders.campaign")`, `mb.choose("open", key)`), sets its height to what it drew with `mb.fit()`, and draws each new answer in place with `mb.onData(draw)`, so a filter or a switch never reloads it; `Anfra.block.pending` says a newer answer is on its way, and the table dims the last drawing meanwhile. Where `draw` fails on an answer, an error stands in place of the drawing, and the next answer starts the script again. One click in the drawing makes one choice. With the keyboard, Tab stops beside the drawing, the next Tab goes in, and there Enter, Space or an arrow key makes one choice, where the script answers that key; the script taking the focus does not count as the reader going in. The rows arrive in the order the table shows them, the reader's sort included. Each column says what it is: `heading` and `full_name`, and for a metric `format`, `unit`, `rollup`, `direction` and `adds_up`, which is true for a count or amount that adds up and false for a rate or average, so the script never guesses from a name. `mb.format(value, name)` writes a number in full, and `mb.meaning(name)` gives a name's governed sentence. A column withheld from the reader is left out and named in `Anfra.block.data.withheld`. Where the parts of open rows overlap, do not add up or cannot be checked, the table says so beside the drawing, once for all the rows that overlap. `mb help reports` and `mb blocks list --json` have the whole list.
- To let a `custom` block open an entity Page, such as a row's full profile, give it `link: stores/[store]`. When a person clicks, the script calls `mb.open(key)`, and the app opens that Page for the key at its own address, with the current filters, so the address can be copied and Back returns. The script chooses the key and never the Page or an address. The Page opens only on the person's own click or key in that drawing, one Page for each, and never on the click that brought them to the page while the drawing loads. To open more than one kind of Page, list the others in `links:` and call `mb.open(key, "people/[member]")`, the Page written exactly as declared; any other Page is refused. A `table` or `map` with a `link` and `draw` has the same call.
- Every query a `custom` block sends is narrowed to the Page's period and comparison. When the script sets its own days, such as deliveries due in the next 30 days, write `period: false` on the block. The period is then left off its queries, and the Page's other filters still apply. Let the drawing say which days it covers. When nothing else on the Page follows the period, the Page leaves out the period and comparison filters.
- A drawn block can read what the semantic layer says of the metrics it uses, with no request. A tile, trend, pivot, map, notice, table, equation or metric card has its own metrics; a `custom` block names its own in `metrics: [sales.net_sales, sales.number_of_orders]` (at most 30, each once, each from a dataset the block lists in `datasets`: `mb check` refuses another, and a name the project does not have, with the nearest). `await mb.metric(name)` answers the governed name, short name, first sentence, number format, unit, direction and whether groups add up, or `undefined` for a metric the reader may not see; `mb.format(value, name)` and `mb.meaning(name)` use the same, and `await mb.change(name, value, base)` writes a change as the table does. `mb.change` is one message to the page per call, for a handful of figures: never call it for each row of a table or each point of a series. A block that names none is told of none.
- A drawn block can show a hover box that its own frame does not cut, however low the drawing is. The script calls `mb.tip({title: "Monday", rows: [{name: "Orders", value: "1,204", color: "--mb-accent"}]}, {x: event.clientX, y: event.clientY})` as the pointer moves and `mb.tip(null)` as it leaves, and the Page draws the box in its own look, whole in the window. Set `touch: true` beside `x` and `y` for a finger. The words are plain text: at most 10 rows, 120 characters for the title and for a name, and 60 for a value. Every row needs a name a reader can see. The Page refuses a tag, an invisible character, an address that starts with `www.` or a scheme such as `https://`, and a color that is not a token, `#rrggbb` or `rgb(r, g, b)`. It does not catch an address without a scheme, such as `example.com`. The box shows only while the reader points at the drawing or has the focus in it, and never in a PDF, a print, Present or a picture. It closes when the reader moves the mouse to the rest of the Page, presses there, scrolls or presses Escape, and a tap on the box closes it too. A screen reader does not hear it, so give each mark an `aria-label` that says the same. A script that draws its own box keeps working.
- To draw several `custom` blocks with one script, give each block its own `settings`: up to 16 plain values the script reads as data in `Anfra.block.inputs.settings`. A value is text, a number, true or false, or a list of up to 12 of them. Text written as a model or dataset, a dot and a name must name a field or metric it has, or `mb check` refuses it with `blocks.unknown_field`. Everyone who may see the block can read its settings, so write no secret there. A dataset the script queries still goes in `datasets`. A program that reads the Page from the API gets the settings as a list of `name` and `value`.

  ```yaml
  - custom:
      script: split_change
      datasets: [sales]
      settings: {rows: dim_stores.region, metric: number_of_orders, floor: 30}
  ```

  ```js
  const { rows, metric, floor } = Anfra.block.inputs.settings;
  ```
- For an application of its own, such as a list with a search and profiles that open over it, set `layout: fill` on the Page. Its one `custom` block then fills the window beside the menu, from edge to edge and to the bottom of the window. One slim bar above it holds the title, the tabs, the filters and the Page's buttons; the subtitle opens from the (?) beside the title, and the questions open from a button.

  ```yaml
  page: Products
  subtitle: Every product, its sales and who buys it.
  layout: fill
  filters: [period, {name: country, show: always}]
  sections:
    - blocks:
        - custom: {script: products, datasets: [sales], height: 900}
  ```

  Such a Page holds one section with that one block; `mb check` refuses anything beside it with `pages.fill_layout`. The Page itself does not scroll, so the script does: set `html, body {height: 100%; margin: 0}`, let the parts that can be long scroll on their own, and draw no border or rounded corners around the whole. The frame follows the window, from 1920 px wide down to a phone, so use media queries as on any Page. In a window too short for the bar and 320 px, the Page scrolls instead. `height` counts only where there is no window to fill: a PDF, a PowerPoint, a preview, Present and a block in a person's space.
- For a report drawn as one sheet, give the `custom` block a `height` in pixels (160 to 2000, 320 without one) and set `exports: [pdf]` on the Page. Its header then shows a `Download PDF` button in place of the Export menu. On a screen 1024 px wide or more, a drawing beside a taller block in the same row grows to the row's height, with `height` as its least; a PDF and a print keep `height`. The PDF is A4 with 24 px around the Page, so under a one-line Page title a block of 1008 px fills the first page and nothing runs over.

  ```yaml
  page: Client report
  exports: [pdf]
  sections:
    - blocks:
        - custom: {script: client_report, datasets: [sales], height: 1008}
  ```


Use `mb blocks list --json` for each block's inputs and examples. The ecommerce project draws a trend with `draw: step_chart` in `pages/products/inventory.yml`. It combines reading blocks in `pages/guides/how-the-shop-makes-money.yml`.

Pages inherit all the filters declared in `shell.yml`. Set `filters: [period, compare]` to select two, or `filters: []` to give a guide no filter controls. A fresh project defaults to `month_to_date` and `prior_period`. The ecommerce example sets `year_to_date` and `prior_year` and adds a channel dimension filter. Add shared dimension filters with their fully qualified semantic dimension, for example `{name: channel, dimension: fct_orders_base__orders.channel}`.

A Page shows a set dimension filter on its bar, and the others under **+ Filter**. Two options change that for one Page, each in an entry with the filter's `name`:

```yaml
page: Customer report
filters:
  - period                              # a plain name, as before
  - {name: country, show: always}       # on the bar at "All" too
  - {name: customer, needed: one}       # chosen before the Page reads anything
  - channel                             # under + Filter
```

- `show: always` keeps a dimension on the bar without a value, so one click opens its values. Give it to the one to three filters people use most on that Page. A reader can put it away with its cross; it then waits under **+ Filter**, and the **Default** tab brings it back. **+ Filter** goes away when it has nothing left to add.
- `needed: one` is for a Page that means nothing without a choice, such as a report about one customer. Until a reader picks one, the Page shows the values to search and pick from, and sends no query. The choice can be changed but not removed, and Clear filters keeps it. `needed: several` takes one or more.

A read, an export or a `get_page` call without the needed filter is refused with `pages.filter_needed`, which names the filter and where its values are. `mb page list --json` and `get_page` without a path list each Page's `needed_filters`. The Page's preview shows the first value. `mb check` refuses `show` and `needed` together, either one on a period, comparison or currency, and a filter listed twice (`pages.filter_conflict`, `pages.filter_repeated`).

A dimension filter can open on one value: `{name: country, dimension: customers.country, default: DK}`. Each Page that lists the filter opens on it, in the web app, page reads, exports and the MCP tool `get_page` alike. A Page that leaves the filter out of its `filters` is not narrowed. A reader clears the default with the cross on its chip, which keeps `country=` in the address, so a copied link opens what they saw. Reset filters brings the default back. An agent reads every value with `--filter country=`, or with `"filters": {"country": []}` in a call.

One block that cannot be shown never hides the rest of its Page. On screen the block says so in its own place: a column the policy tag check has locked reads "Locked until your data team confirms who may see this data.", with the column and the fix under Details for an admin. Details keeps the screen plain and is no access control: a query on the metric names both to anyone who may run it. In the Markdown export and `get_page`, a line such as `_Not shown: trend._` with the reason stands where the block would be. A limit or an outage still ends the whole read, so retry it.

### Filters in a call

An agent passes the filters of a Page to `get_page`, `mb page export` or the API. One the Page cannot read is refused, never left out, and the refusal says what the Page takes and gives a call that works:

- **A name the Page does not list:** `pages.filter_not_offered`, with the names it has. So are filters sent for the list of Pages or for a page of the Metrics Book. A `parameter` for a Page that is not about one entity is `pages.parameter_unused`.
- **A period or comparison it has no name for:** `pages.filter_value_unknown`. A period is a name such as `last_month` or `year_to_date`, never dates. For `last month`, or for `2026-11-01 to 2026-11-30` in December, the refusal answers `last_month`. For any other days, query the metric.
- **A value nobody has, in `get_page` and the Markdown export:** `pages.filter_value_unknown`, with values that exist. A reader with row rules gets the same answer for a value they may not see.
- **Another currency, in the same two:** the filter names the currency the numbers are in and converts nothing.

The web app is different on purpose. An old link with a period or filter the Page no longer has still opens, on the Page's own default.

### A filter that takes one value

A reader can tick several values of a dimension filter. Where the numbers only make sense for one at a time, say so on the filter in `shell.yml`:

```yaml
filters:
  - { name: team, dimension: dim_partner_status_today.team, pick: one }
```

A reader then picks one value, another replaces it, and choosing the chosen one takes it off. No value is allowed and means all. It is not `needed: one`, which is a Page's option and holds the Page until something is chosen. The two can be used together.

A read, an export or a `get_page` call with several values is refused with `pages.filter_takes_one`. A link or a saved view with several values shows the choice in the Page's place, with the named values first and **Clear this filter** to take them all off. Nothing picks the first value for the reader. `mb page list --json` and `get_page` without a path list each Page's `pick_one_filters`.

`mb check` refuses `pick` on a period, comparison or currency, a list as the filter's `default`, a Page that says `needed: several` for the filter, and a tile's link whose `where` keeps several values of it (`pages.filter_conflict`).

### Figures a filter does not reach

A metric that counts a model with no join to a filter's model is not narrowed by that filter. Its figure is still the total of everything. In a table, a pivot or a map whose rows do not reach a metric, every row repeats that total.

`mb check` refuses both. It asks anfra, for every metric of every block, whether each dimension filter the Page lists and an entity Page's parameter reach it (`pages.filter_unreached`), and whether the block's rows split it (`pages.rows_unreached`). The refusal names the Page, the block, the metric and the filter. Move the metric to a Page without the filter, or join the models in the dataset.

When a figure is meant to stay whole, such as all partners beside the partners of one market, say so on that block:

```yaml
- kpi_tiles:
    metrics: [number_of_orders, number_of_partners]
    ignores:
      number_of_partners: [market]
```

- `ignores` names a metric of the block and what it does not follow: a filter's name, the entity's parameter, or the field the rows are, as `model.field`. An entity Page's `header` takes it too.
- It covers that block, that metric and that name alone. `mb check` refuses a name that does reach the metric (`pages.ignores_unused`), so it goes away when the join arrives.
- A `custom` block lists the metrics its script may ask about, and the script chooses how. There `ignores` also covers a filter that anfra refuses for the metric. In any other block that figure cannot be drawn, so move it or add the join.
- A sub page of an entity Page shows its parent's `header`. When only the sub page lists the filter, `mb check` still refuses the header, and `ignores` goes there.
- A filter can reach a metric only through the calendar: leads have no plan, but share their days with the members who do. It then picks the days on which anyone held the plan, and the figure is everyone's total on them. `mb check` refuses that as a filter that does not reach the metric. A filter on the calendar itself, such as a weekday, is fine.
- The check does not ask whether the Page's period reaches each metric. A metric that leaves the date out on purpose, with `of_all`, shows the same number in every period.
- For the period, write `period: false` on a table, `kpi_tiles` or a `custom` block, as before.

The Page still marks such a figure, meant or not: a small mark beside it gives the reason on hover, focus or tap, such as "Not filtered by Market." Print, the PDF and the PowerPoint write the reason under the block, and so do Markdown and `get_page`. A filter with no value marks nothing. A metric with `hidden: true` that a `custom` block lists in `metrics` is not marked, since it is a helper of the script, such as the last day with data. `mb check` still asks for it under `ignores`. The CSV holds the numbers alone. A figure the api cannot decide for itself, such as one defined with `keep_grains`, is not marked, and `mb check` still decides it.

### Filters narrow each other's lists

Once a reader chooses a category, the subcategory filter lists that category's subcategories. A list is narrowed by the chosen filters whose fields describe the same rows: a field on its own model, or on a model reached by many-to-one joins. A choice never travels from the many side to the one side, and the period narrows nothing. It is worked out from the dataset's relationships, with nothing to set.

The list says "Narrowed by Category" and offers "Show all". A chosen value that no longer fits is kept and marked "no match"; after a reader's change its chip offers "Remove". A link, a saved view or a default never drops or changes a value. A list is not narrowed by a field that is masked for the reader, or one they may not filter on.

Where category and subcategory are on one model, each narrows the other: with a subcategory chosen, the category list would hold only its category. Say which filter is under which in `shell.yml`, and the lower one never narrows the one it is under, nor anything above that:

```yaml
filters:
  - { name: category, dimension: dim_products_base__products.product_category }
  - { name: subcategory, dimension: dim_products_base__products.product_subcategory, under: category }
```

`mb check` refuses a name that is no dimension filter (`pages.unknown_filter`), a loop, and a parent that cannot narrow the filter under it (`pages.filter_conflict`). To list every value of one filter whatever else is chosen, set `narrowed: false` on it.

## Print a statement as a document

A Page with a `statement` block prints as a document when exported to PDF; any other Page keeps its screen layout. Run `mb page export partners/[partner] --pdf --parameter P-1 --out statement.pdf`. The PDF follows these rules:

- The statement block prints a masthead where it sits (put it first): the logo when the brand has its own, the Page title, the statement's label, the period and "Issued" with the date, the time zone (UTC) and the project's date format.
- Every table prints as a plain table with all its rows in the declared `sort` order, its header repeated on each page, and no search, sort, paging or download controls. Change chips are left out, status chips stay.
- A section with nothing to print is left out ([below](#sections-with-nothing-to-show)), and so is a table column with no value in any row. Other blocks print as they are, without their controls (metric tabs, view and size pickers, "Show every point", download links). A section's heading stays with the block under it: a chart, map or grid that does not fit moves to the next page whole, with its heading. A real zero is a value and stays.
- The foot of each page holds the brand's `statement_footer` ([Brand your workspace](/docs/guides/appearance/)) and "Page X of N".

A statement lists extra facts about its entity with `facts: [partners.country, partners.manager]`. Each is a text dimension of the label's model, read with the same query and the same access as the label, and printed under it. A fact that is not text, or has no value, is left out. `mb check` refuses a fact on a statement with no label and dataset (`pages.statement_fact`).

A table column takes a printed heading with `label`, for example `{metric: number_of_orders, label: Orders}`. The label is 1 to 60 characters (`pages.column_label_empty`, `pages.column_label_long`) and changes only what the page shows. The governed name stays in the catalog and in the CSV.

A column of a table with `draw` takes a `role` that tells the script what it is, so it reads the column by role and never by a name it guesses: `metric`, `own`, `low`, `high`, `healthy_low`, `healthy_high`, `group`, `count`, `small` or `small_reason`. Each role is one column (`pages.column_role_repeated`), `low` comes with `high` and `healthy_low` with `healthy_high` (`pages.column_role_pair`), and a table that nothing draws takes none (`pages.column_role_needs_draw`).

A metric column in a printed statement takes `hide_when_all_zero: true` to leave the column out when every row is zero or has no value, for example children's places at a partner with none. Without it a real zero is a value and the column stays. The setting changes the PDF only.

### Sections with nothing to show

A Page with a `statement` block is one entity's report, and some of its sections fit only some entities. On the screen, a section whose blocks all have nothing to show takes no room. The others are numbered without a gap, and one line under the last section names what was left out: "Nothing in this period: Day passes, Lane hire". There is no setting for it. A Page without a `statement` keeps every section.

A section stays, with its message, when:

- a block in it failed to load, or holds something the reader may not see
- a filter other than the dates is set, since the section may have something without it. A filter the Page needs does not count
- it has no title, since the line could not name it
- its table says "All dates" or "Rows from all dates", or it holds figures without a date, since the line says "in this period"
- it holds a block that is never empty, such as `kpi_tiles` or `prose`, or one drawn by a script that does not listen with `mb.onData`. A table counts as empty when it has no rows, or no value beside its row names; a real zero is a value. A `trend`, `pivot`, `map` or `profit_and_loss` counts as empty when it has no data, and a block with metric or split buttons only when no other choice could hold something. A `map` with a `heat` layer also needs that layer to have no places and no note, and a street map (`places`) never counts as empty

Nothing the reader has seen moves while the Page loads. Sections appear from the top, each once those above it have answered. After a change of dates the Page keeps its sections until all have answered, then changes once. Another split or an unfolded tile leaves the closing line as it is.

The PDF prints no line, and leaves out every section with nothing to print: also while a filter is set, without a title, or with a table of all dates. A block that failed or holds something the reader may not see still prints. Present, PowerPoint, Markdown and `get_page` keep every section. A section the reader may not see at all is in none of them, and the line never names it.

A table on such a Page shows 0 for a count that is missing beside another count in its row, since there was none of that kind. A count here is a metric tagged `unit:count` with `rollup:sum` or `rollup:distinct`. An amount, a rate, a balance and a row with no count at all stay empty, drawn as an en dash (–) that a screen reader says as "No value", because the value may be unknown. A count that shows its change (`change`) says that its row was counted, but its own cell keeps the rule for a change. The parts of an opened row and the Total row follow the same rule. The PDF, Present and PowerPoint show the same 0, but the PDF leaves out a count column that is empty in every row, where the screen shows 0. Markdown, `get_page` and the CSV keep what the query returned, and a script that does not listen gets its rows and totals unchanged.

### Export a wide table

A `profit_and_loss` or `pivot` block scrolls sideways on the screen when its columns do not fit. In a PDF and a PowerPoint it is split into parts instead. Each part repeats the row names and the Total, and says which columns it holds, such as "Jan 2026 to Jun 2026, part 1 of 2". The Total still covers all of them, so it reads "Total, all months" there. A pivot shows its first 30 columns at most, in a file as on the screen; a line above it then says how many there are. The share and the change stand on the last part. In a PowerPoint each part is a slide of its own.

A `table` keeps its columns together. One too wide for a PDF is drawn smaller until it fits.

A drawing by a script of your own is not split. Draw it so that it fits the width it gets.

### Choose the formats

Present mode, Markdown, PDF, PowerPoint, a picture of one block (`png`) and CSV downloads are available by default. A PowerPoint holds tables and key numbers as its own, and every other block as a picture. A chart in a PDF or a PowerPoint has nothing to press, such as metric tabs or a download button, and the name of the metric it shows stands as text. Set `exports` or `csv` in `shell.yml` for project defaults, then override them on individual Pages. Blocks can opt out of formats enabled on the Page. Tables, pivots and maps have their own `csv` switch; every other block follows the page's. The reader's permissions apply to exported data.

A block's Download icon opens a menu. Download CSV saves its numbers or rows. A table's CSV has all its rows; its picture shows the search and segment on screen. Download image saves a PNG of the block as the reader sees it, with the Page's filters and theme, at the block's own width on the reader's screen with an even margin around it, and twice as sharp. A picture does not scroll, so a table, a pivot or a statement with more columns than fit is drawn as wide as its columns. It shows the block as the reader has it: the metric they chose, the chart or the table, a table's sort, search and page, a tile's open breakdowns and a statement's closed groups. A map opens at its place, not where the reader moved it, and a table's rows of one person's own (`mine`) cannot be drawn. What only a screen can press, such as a search box or the switch between chart and table, is left out, and the name of a chosen metric stays as text. A block too large to draw says so: narrow the filters, or download the CSV. A header above the block holds what a reader needs to read the picture alone: the block's title, or its section's title when the block has none, the filters as the filter chips say them, such as `Market: UAE`, and the period with its comparison. The server draws it as the signed-in person, the same way it draws a PDF, so a value you see masked stays masked in the picture, and a demo visitor gets no picture. The image is offered where the Page's `exports` and the block's own hold `png`; set `exports: [pdf]` on a block to leave it out. A project or Page that sets `exports` explicitly lists `png` too, or its blocks have no picture. With `csv: false` the menu offers the image alone, and where there is no image either the block has no icon. A block that has no numbers of its own, such as a statement of facts or a drawing without `mb.csv`, offers the image alone. A guide's words and lists have no picture, as they read as part of its text: `areas`, `metrics`, `metric_list`, `glossary`, `naming` and `prose`. Its figures do: `equation`, `bridge`, `drivers` and `metric_card`. A `bridge` or `drivers` picture, and any of the four on a Page with no filters, names the period the figure reads, the last 90 days against last year. A `bridge` and `drivers` read the whole metric whatever the Page is filtered to, so their picture names no filter or entity and says `Page filters not applied`. A block with nothing to show offers neither, and Present shows no icon on any block. Tiles that several blocks share in one dashboard row have no picture, as the row is no one block; give a block its own row of tiles, or its own section, to offer one.

## Add tabs with sub pages

A page's sub pages are the files in the folder named after it, shown as tabs under its title. `pages/sales/overview.yml` lists them in tab order with `subpages: [by-country]`, and `pages/sales/overview/by-country.yml` is one. A tab reads the sub page's `tab:` label, or its `page:` title; the parent's tab reads Overview. In the sidebar the sub pages fold under their page. They show while the reader is on the page or one of its sub pages, and the arrow beside the page shows them without opening it. `mb page add sales/overview/by-country --title "By country"` writes the file and lists it in the parent.

An entity page has tabs the same way. `pages/partners/[partner].yml` lists `subpages: [usage, agreement]`, and `pages/partners/[partner]/usage.yml` is the Usage tab. A tab is read for the same entity: `/pages/partners/P-1/usage` scopes every block to partner `P-1`, exactly as `/pages/partners/P-1` does, and its tab links keep the key. Export one with `mb page export partners/[partner]/usage --markdown --parameter P-1`.

`mb check` refuses a listed sub page with no file (`pages.subpage_missing`), a file the parent does not list (`pages.subpage_unlisted`), a sub page with sub pages of its own (`pages.subpage_nested`), a sub page with an entity parameter of its own, such as `pages/partners/[partner]/[country].yml` (`pages.subpage_entity`), a sub page listed in `shell.yml` (`pages.subpage_in_shell`), and a page in a `[name]` folder whose entity page is missing (`pages.subpage_orphan`). The shell lists the parent, and the sub pages show under it.

## Add a sidebar group

Add a group under the existing `groups` key in `shell.yml`. In the ecommerce example, append `{name: Sales, teams: [sales_viewer], pages: [sales/overview]}` after the template's closing comment and before the closing bracket of the list. In a fresh project, replace `groups: []` with the following.

```yaml
groups:
  - name: Sales
    teams: [sales_viewer]
    pages: [sales/overview]
```

Groups without `teams` appear under every team selection. The team switcher filters groups using their `teams` names. Switching to a team keeps the open page when it is in a group without `teams`, a group that names the team or the Metrics Book. Otherwise it opens the team's home, when it is curated or has key numbers of its own, or the first page of the team's first group when the team has no home. Its choices include team names attached to visible groups and curated homes available to the reader. Use `{page: sales/overview, badge: number_of_orders}` as a group entry to show a metric count when the reader can query it. The Page's `audience` controls who can open it under the default Page policy. It defaults to `everyone`. Set `audience: [sales_viewer]` to restrict it to that role and admins. Dataset and row permissions still apply to each read. See [access policies](/docs/guides/access-policies/).

Name the icon in front of a page with `icon`, as in `{page: sales/overview, icon: circle-dollar-sign, badge: number_of_orders}`. The value is a [lucide](https://lucide.dev/icons) icon name in kebab-case. The sidebar and the home draw only the curated set in `apps/cli/src/metrics_book/assets/shell_icons.json`, and `mb check` refuses another name with `pages.unknown_icon` and the nearest allowed names. A page without `icon` keeps the icon guessed from its path. Sub pages and guides keep theirs. A badge whose number cannot be read shows a small dash, and the page still opens.

An entity page is titled with the entity's own name. The Page's name stands above it, small, and opens the Page that lists the entities. Add a `header:` to say more about the entity on one line under its name, instead of a table with one row:

```yaml
page: Order details
header:
  status: orders.fulfillment_status        # drawn as a chip beside the name
  image: order_photos.photo                # optional: a small picture beside the name
  facts:                                   # one to six, in this order
    - orders.sales_channel
    - {dimension: orders.order_created_date, label: Ordered}
    - {dimension: orders.order_total_incl_vat, label: Total incl VAT}
```

- A dimension shows the entity's own value, whatever the period and filters. A metric, written `{metric: total_net_sales_excl_vat, label: Net sales}`, shows its value for the Page's period and filters.
- Something that happens once, such as an order, takes its amount from a dimension. A metric there says "No value" when the order falls outside the period.
- `image` names a dimension that holds a small picture as text, such as `data:image/webp;base64,...` (WebP, PNG or JPEG, at most 200,000 characters). 400 by 300 pixels is sharp on every screen. The Page reads it last, so no number waits for it, and holds its place from the start. An entity without a picture, or one the reader may not see, shows the initials of its name. Keep pictures in a model of their own with one row per entity, joined to the dataset of the other fields. A Page with `layout: fill` shows none.
- `label` is at most 24 characters. Without one, the field's own label stands there.
- The tabs of an entity page show its header, so write it once, on the Page the tabs belong to.
- Metrics Book finds the dataset that holds the dimensions. Name it with `dataset:` when several do.
- A field with a policy tag shows masked to a reader who may not see it. A reader who may not query the dataset gets no line.
- The Markdown export, `get_page` and the PDF show the same line. `mb check` refuses a field or metric the dataset cannot answer for this entity with `pages.header`.
- On the screen a `statement` block is left out where the top of the Page already says what it would. The PDF keeps it.

An entity page opened for a key that no row has answers "Page not found", as a page that does not exist does. So do its tabs, `get_page` and `mb page export --parameter`. Metrics Book looks the key up as the reader, in a dataset that holds the entities, so a key the reader may not see, through a row rule, a policy tag or a dataset they may not query, answers the same. The period and the Page's filters play no part: an entity with nothing in the period still opens.

A table or map links to an entity page through a dimension named like the page's parameter. A list whose key has another name, such as late orders by `customer_id`, can link to `customers/[customer]` once `semantic/metric_values.yml` declares it:

```yaml
entity_keys:
  fct_late_orders.customer_id: customer
```

`mb check` asks for proof that it is the same key. The dimension shows its dbt column as it is stored, and the column has a dbt `relationships` test to the page's column, with severity error and no `where`, `limit` or `error_if` (`entity_keys.untested`). A key with a policy tag is refused (`policy_tags.entity_key_tagged`), because it is written in the page's address. That holds for the key of every table, column and map with a `link`, declared here or not.

A reader who may not open the linked page gets the block without the link: the page's path is not sent to them. The same holds for a tile's link, a link in a `prose` text, the `link` and `links` of a custom block and those of an HTML app: `mb.open` is then refused, as for a page that is not declared.

A row can also name something it is not itself, such as a contract and its customer. Give that column the link, and the dimension that holds the page's key:

```yaml
- table:
    rows: fct_contracts.contract_number
    columns:
      - dimension: dim_customers.customer_name
        link: customers/[customer]
        key: dim_customers.customer
      - contract_value
```

The column shows the name and opens the customer. Leave `key` out when the column is the key itself. The key follows the rules above, and the row can have a `link` of its own beside it. A masked or missing key opens nothing. A drawn table shows its own names, so it takes no column link (`pages.link_draw`).

An entity page, such as `pages/products/[product].yml`, sits in a group like any page. Quote its path, because of the brackets:

```yaml
groups:
  - name: Products
    pages:
      - products/overview
      - { page: "products/[product]", icon: package }
```

The sidebar shows the page's title and keeps it marked on every product. Opened there, the page offers a searchable list of products. Pick one and it opens at `/pages/products/<key>`. The browser remembers the product each reader opened last and opens it directly next time, while it is still there and they may read it. Signing out forgets it. On the page, the button beside the title opens the same list. Switching keeps the period, the other page filters and the open tab.

The list shows each product's display name, with its key behind it. It takes the name from the block that already gives one: the `label` of a `statement` on the page or its tabs, else the `label` of a table of products there, else the `label` of the table or map that links to the page. Without one it shows keys. `mb page list --json` gives the dimension as `entity_label`. The list is an ordinary governed query, so dataset access, row rules and masking apply. A masked name shows the key, and a masked key offers nothing. The list is read when it opens. An entity opened from a link has its name read once the page is idle. A list of more than 1,000 shows 1,000 of them and searches the rest by name or exact key. A key of only dots, or one that holds a backslash or a control character, has no address, so it is not offered and gets no link.

Use `{app: goals}` as a group entry to link the Goals page, as the ecommerce template does after `management/overview`. It is an app screen, not a page file, so it has no `pages/` definition. The sidebar shows it only while a goal plan (`goals/<year>.yml`) is deployed and hides it otherwise. `{app: <name>}` and `{app: <name>, screen: <screen>}` name an [app with its own backend](/docs/guides/apps-with-a-backend/); `mb check` reads them, and the sidebar leaves them out until apps are served.

### Put pages in folders

A group with many pages can hold folders. A folder is an entry of the group's `pages`, with a name, its own pages and, if you like, an `icon`:

```yaml
groups:
  - name: Sales
    pages:
      - sales/overview
      - folder: Orders
        icon: package
        pages:
          - sales/orders
          - { page: sales/returns, badge: number_of_returns }
      - folder: Countries
        pages: [sales/countries, { app: planning, screen: targets }]
```

A folder takes every entry a group takes, but no folder: one level inside a group. Without an `icon` it shows a folder.

- The folder that holds the open page stands open. Going to a page in another folder closes it. A folder the reader opens or closes by hand stays so until they open another page, a sub page or another product included, and only in that tab.
- A folder shows only the pages the reader may open. One with none of them is not in the menu, by name or in any other way. Goals is open to everyone, so where Goals is all a reader may open in a folder, it stands outside the folder for everyone but an administrator.
- A closed folder with a badge inside that is not zero shows a dot, and one the reader closed over the open page stays marked.
- In the narrow column the folder is its icon, and a press shows its pages under it. The narrow column shows no numbers, so it shows no dots.
- Folders change the menu alone. The page's address, the home, search and the page list stay as they are.

`mb check` refuses a folder with no pages (`pages.folder_empty`), a folder in a folder (`pages.folder_nested`), two folders of one name in a group (`pages.folder_repeated`), a folder in the book's group (`pages.folder_in_book`) and a page listed twice in a group with folders (`pages.listed_twice`, a warning in a group without).

## Choose the home's key numbers

The home leads with key numbers: one tile per metric, with its value, its change on last year and a trend. Name them under `home` in `shell.yml`, as `dataset.metric`, in the order they show, at most 8. The ecommerce template leads with net sales, expected contribution profit, orders and average order value.

```yaml
home:
  metrics:
    - ecommerce_sales.total_net_sales_excl_vat
    - ecommerce_profit.total_expected_contribution_profit_excl_vat
```

A reader sees only the numbers their access lets them see: a metric whose value is hidden from them is left out, and the next one moves up, so no tile is empty. A person who has chosen key numbers of their own sees those instead, with "Hidden for you" on one whose value is hidden from them. Without `home`, the home shows the project's `tier:north_star` metrics. `mb check` refuses a metric the catalog does not list, a repeat and more than 8, and suggests the nearest metric name.

A team can lead with its own numbers. List them under `home.teams` in `shell.yml`, one entry per team, with the same rules as `home.metrics`: `dataset.metric` names in the order they show, at most 8. The team is a role named on `teams:` of a group.

```yaml
home:
  metrics:
    - ecommerce_sales.total_net_sales_excl_vat
  teams:
    - team: marketing
      metrics:
        - ecommerce_marketing.total_marketing_spend_excl_vat
        - ecommerce_marketing.marketing_efficiency_ratio
```

A team's numbers lead the home of whoever picks the team in the Team switcher, under a title that names it, such as "Key numbers · Marketing". With no team picked, a person sees the numbers of their first team in `shell.yml`'s order, and never another team's: where that team has none, the project's lead. Switching team changes the numbers, the title and the team's pages on the home at once. Where an admin [curated the team's home](#curate-a-teams-home) with metrics, those lead instead, in the team's order. A person's own pins lead before both. `home.metrics` is for everyone else: a reader in no team, a team with no list, a team none of whose numbers the reader may see, and the demo's visitor. A reader gets a team's list only when they can see a group that names the team. `mb check` refuses a team no group names, with a close team name or how to declare it, and a team listed twice.

## Shape a Page with a layout

A layout says where each part of a Page stands: the title, tabs, filters, saved views, freshness, actions and questions in rows above the sections, and the sections in one to three columns. It says so for three widths: desktop, `tablet` below 1024 px and `phone` below 640 px. The core ships `standard`, which every Page gets unless something names another, and `fill`, where one block fills the window. Every part stays on the Page at every width: a layout decides where a reader finds Export, never whether. A guide takes no layout.

A Page gets the first layout that is named by: its own `layout`, the `layout` of the menu group in `shell.yml` that lists it (or, for a sub page, its parent), `layout` at the top of `shell.yml`, and `standard`. `mb page list --json` gives each Page's `layout` and `layout_from` (`page`, `group:<name>`, `shell` or `core`).

```yaml
# shell.yml
layout: compact
groups:
  - name: Maps
    layout: fill
    pages: [stores/map]
```

A project's own layout is `layouts/<name>.yml`. Start it from one of the core's and change only what differs, so it keeps the core's later fixes:

```bash
mb layouts --json
mb layouts show standard --json
mb layouts new compact --extends standard
```

`mb layouts` lists each layout, what it extends and how many Pages use it. `show` prints one at its three widths with each part's options, the default marked. `new` writes `extends` alone, never overwrites a file and does not edit `shell.yml` or a Page: it prints the line to add. `mb shell parts` lists the project's default layout, the others and what each Page uses.

A layout whose body scrolls the block says the most the rows above it may take, `body: {scroll: block, top_band: 4rem}`, with a width's own where it differs. `mb page preview PATH --width 375` draws the Page on the local stack at 375, 768, 1280 or 1920 px. The preview draws the title and the sections, not yet the filters, tabs, buttons or columns, so look at those in the web app. It therefore does not measure `top_band` yet, and its output says so (`not_drawn` in the JSON).

## Give a Page a look of your own

Colours, fonts and corners for every Page belong to the brand. For one Page, section, block, row, column or part, write a class in `styles.css` at the project's root and name it with `class`:

```yaml
# pages/finance/month_end.yml
sections:
  - title: Where we landed
    class: summary-panel
    blocks:
      - kpi_tiles: { metrics: [net_revenue], class: headline }
```

```css
/* styles.css */
.summary-panel {
  padding: var(--mb-space-4);
  border-radius: var(--mb-radius-card);
  background: var(--mb-sunken);
}
.headline .mb-kpi-value {
  font-size: var(--mb-type-display);
}
```

`styles.css` says how a part looks. The layout says where it stands and how wide it is. Whoever wants another shape draws the part. So a width is `width` on the block or the `span` of a layout's column, a place is a layout's row or column, and another shape is `draw` on the block.

Every selector starts with a class of your own, and every size, space, corner, font and colour is a token. `mb check` refuses, with the line and what to write instead, whatever hides, moves, covers, fades, sizes or arranges something, loads a file, or puts text under 4.5:1 on its ground in light or dark. It also refuses a `class` that no rule defines.

The filter chips take a look too: `--mb-chip-ink` and `--mb-chip-ground` on `[data-mb-chip]`, with a border, corners, padding and an icon size. No rule can hide a chip. What tells a reader that a value is masked, late, failed or part of a total keeps the core's look, and so do dialogs, the menu and the sign-in page.

The two kit classes `mb-card` and `mb-panel` need no rule of yours. `mb styles` lists each class and what uses it, and `mb help styles` lists every property, name and value you may write.

## Choose what the web app serves

An optional `ui` block in `shell.yml` says which screens the web app serves and where a link goes when our screen for it is off. Every key is optional, and a project without `ui` serves everything.

```yaml
ui:
  enabled: true # false serves no screens; the API, MCP and docs stay
  sections:
    off: [goals, admin] # home, catalog, search, inbox, goals, saved, questions, reports, pages, apps, book, settings, admin
  links:
    metric: https://portal.example.com/metrics/{dataset}/{name}
    question: null # no link at all
```

Link kinds are `metric` ({dataset}, {name}), `dataset`, `term` and `model` ({name}), `report` and `page` ({path}) and `question` ({id}). A template is an absolute `https` URL that uses exactly its kind's placeholders, or `null`. `mb check` refuses an unknown section or kind with the nearest name (`shell.section_unknown`, `shell.link_kind_unknown`), `sections` with `enabled: false` (`shell.sections_without_ui`), and a bad template (`shell.link_placeholder`, `shell.link_not_https`). Groups and home may name a section that is off: our web app hides those entries, and a custom frontend still reads them. A link whose section is off and has no template goes out with no link. With `apps` off the project's [apps](/docs/guides/apps-with-a-backend/) are not opened, listed or given a token, and with `pages` off there are none either. `GET /api/v1/shell` returns the compiled block as `ui`. [Build your own frontend](/docs/guides/build-your-own-frontend/) covers `mb shell`, links and the contract.

## Choose each part of the screen

`parts` in `shell.yml` says what the project chose for the navigation and for the front screen of a section. A part left out is ours, so a project without `parts` looks and works as before.

```yaml
parts:
  nav:
    template: side # side (ours), none or your own shell/<name>.js
    settings:
      hide: [resources, help] # search, alerts, help, home, groups, resources, teams, space, recent
      order: [search, home, groups] # search, home, teams, space, recent, groups, resources
  home: { screen: { page: sales/overview } }
  goals: { screen: { app: planning, screen: targets } }
```

`hide` takes a button or list out of the navigation, and its screen still opens by address and from links. `space` is a person's own saved things, and `recent` the last ordinary pages they opened before the open one, at most five: a page shown among the saved things is left out, and so is an entity page, which opens for one key. `none` shows the logo and the account button with no list. The navigation cannot be off.

### Draw the navigation yourself

`mb shell template new tabs` writes `shell/tabs.js`, a small working navigation, and `mb shell template copy side` writes a copy of ours. Neither overwrites a file or edits `shell.yml`; both print the line to add:

```yaml
parts:
  nav:
    template: shell/tabs.js
    settings:
      place: top # side (the default) or top
      size: 64 # px: side 56 to 480 (256), top 40 to 120 (56)
```

There is no bar of ours over the screen to choose: a bar on top is a drawing of your own with `place: top`, and `mb help parts nav` has a short one that passes the preview. If it fails, the person gets our navigation at the side.

The script runs in a sandboxed frame. It gets the navigation object, with only the entries the person may open, and asks the app to open one after a press. A group's entries hold every page, and its [folders](#put-pages-in-folders) stand beside them, so a script that draws no folders still shows every page. It makes no call, stores nothing and imports nothing. `mb help parts nav` gives the whole runtime, the settings and the checks. `mb check` refuses a missing file or a link (`shell.template_missing`), a call or storage (`shell.template_unsafe`), a typed colour or size (`shell.template_literal`) and an `mb-` class the kit lacks (`shell.template_class`). It notes when our side navigation has changed since your copy (`shell.template_behind`) and warns when `shell/` has no owner in `CODEOWNERS`. If the script throws or draws nothing, the person gets our navigation, at the side.

With the local stack running (`mb dev up`), `mb shell preview` shows you the result:

```bash
mb shell preview --json
```

It draws the front page at 1920, 1280, 768 and 375 px, in light and dark, with the menu open on the narrow ones, and once more with 40 long entries and with none. The pictures go to `.metrics_book/state/kit-preview/nav/`. It then uses the navigation as a person would and refuses when your script did not start (`nav.falls_back`, with its first error), Tab or Enter misses an entry, or a closed [folder](#put-pages-in-folders) has neither a control with its name nor its pages drawn (`nav.every_entry_reachable`), the open entry is not marked for a screen reader (`nav.current_marked`), something is cut off (`nav.everything_fits`), or text is faint or a target small (`nav.readable`). It does not press a closed folder to see that it opens, and a control with the folder's name for something else counts, such as a group's heading. It reads as a service account, so check apps, alerts and your own space by signing in.

`home`, `catalog`, `goals`, `questions` and `reports` take `screen`: a page under `pages/` or a screen of an [app](/docs/guides/apps-with-a-backend/). It replaces the section's front screen alone, so a metric still opens on our metric screen, and a team's home stays ours. A person who may not open the replacement gets our screen, and so does everyone while the section, or the `pages` or `apps` section the replacement needs, is off. A screen of an app is shown only in a person's own browser session.

`mb shell parts` lists each part, what the project chose and what else it could choose, with `--json`. `mb help parts nav` gives the navigation's settings and rules. `mb check` refuses a part, setting or choice the core lacks and says what would pass (`shell.part_unknown`, `shell.setting_unknown`, `shell.part_choice`), and a page, app or screen that does not exist (`pages.unknown_page`, `apps.unknown_app`, `apps.unknown_screen`). It warns, without failing, when fewer people may open a replacement than see the section (`shell.screen_audience`): a page whose audience, or whose parent page's audience, is not `everyone` and does not list `viewer`, or a screen whose permission `viewer` does not hold.

## Curate a team's home

The teams are the names under `teams:` on the groups in `shell.yml`, in that order. Each is also a role: give it to the team's people in **Access**. A role that no group names as a team gives access only, so it has no home and no alert editors. An admin can add a Page to a team's shortcuts as soon as it is deployed. Open **Teams** in **Settings**, select the team and enter a **Heading**. Choose **Page** under **Item kind**, enter `sales/overview` in **Target**, then select **Add item**. Use **Up** and **Down** to order links and **Save** to apply the change. You can also pin areas, metrics and HTML reports. Link to an entity Page from its table using the row's key. If another admin saves first, use **Reload team** before saving.

A curated home can hold up to 50 items. It resolves links using the current reader's access. Its metrics lead the home of the team's members as [key numbers](#choose-the-homes-key-numbers): the first 8 the member may see, with a value, a change and a trend. They are not repeated as cards under Your team, where its pages, areas and reports stay. Use **Impersonate** beside their name in **Access** to check what the team member sees under Your team on their home and in the sidebar. The CLI can also read a resolved home with `mb curation home --json`, where each team lists its `key_numbers`. See the [team curation commands](/docs/reference/cli/commands/#curation).

## Join datasets in a table

A table shows one row per entity, with metric columns from more than one dataset:

```yaml
- table:
    rows: fct_orders_base__orders.shipping_country_code
    columns:
      - total_gross_profit_excl_vat # ecommerce_profit
      - number_of_orders # ecommerce_sales
      - return_rate_value # ecommerce_returns
    sort: total_gross_profit_excl_vat
    totals: true
```

- The main dataset decides which rows show. It is `dataset:`, or else the first in column order that answers a metric column and holds the rows, label, dimension columns and segments.
- Every other metric comes from the dataset that defines it, under the same filters, and joins on the row key. A row with no match there shows an empty cell. A row only the other dataset has does not show, so pick the main dataset with the rows you want.
- Each other dataset must hold the rows, the field of each filter the Page shows and the field of an entity Page's parameter. Otherwise `mb check` refuses with `pages.table_dataset` and names the metric, the dataset and the missing field.
- The period narrows each dataset on its own date from `semantic/metric_values.yml`. A dataset with no date there shows its numbers for all time, as it does in a table of its own.
- The first metric of the main dataset ties the rows to the period. Without one, or with one that has no date in `semantic/metric_values.yml`, the table lists rows of every date. It then says "All dates", or "Rows from all dates" when a column of another dataset still follows the period. The Markdown, `get_page`, the PDF and the PowerPoint say the same.
- `mb check` warns with `pages.table_period` about such a table on a Page that lists a period filter, and names a metric to add. If the table is meant to list every date, write `period: false` on it.
- `period: false` reads the whole table without a period, also when its metrics have a date: the rows, the columns of other datasets, the totals and the rows a reader opens. Use it for a list of how things stand now, such as open orders. The screen, the CSV, `get_page` and every export agree, the table says "All dates" unless a script that does not listen draws it, and the Page's other filters still narrow it. `mb check` refuses `change` on such a table with `pages.table_change`, because a change compares two periods.
- A Page that lists no period filter still narrows its tables to the shell's default period. Write `period: false` on a table there that should not follow it.
- `kpi_tiles` take `period: false` too, for a few figures that sum up such a list. Each figure and breakdown then covers every date: a snapshot metric (`latest_`) reads its latest loaded day, and a count or amount equals the Total row of a `period: false` table of the same metric. The tiles say "Latest", show no change and offer no rows behind their numbers, and the Page's other filters still narrow them. The screen, `get_page`, `mb pages plan` and every export read them without a date bound. `mb check` refuses `sparkline` beside it with `pages.tiles_period`, because a sparkline draws the period's weeks.
- When nothing on a Page follows the period, the Page leaves out the period and comparison filters. A saved view or a link that still carries a period opens the Page as usual.
- Each other dataset is one more query toward the Page's limit of 40. A table one dataset answers runs one query, as before.
- Some metrics cannot share a query: they count the same thing by different joins, or the rows do not split one of them, as ad spend by order. The Page asks for them in queries of their own and joins the rows, in a table, a profit and loss statement, a tile, a chart and a goal alike. A table joined this way makes its CSV in the browser. The table shows the refusal instead, and names the metrics, when it cannot match the rows for sure: the row key is masked for the reader, the answer is cut, or a script draws the table. An answer counts as cut with more than 1,000 rows in a file, such as a PDF or the Markdown export, so a file can show the refusal where the screen shows the table. Put the metrics in two tables then. In a table that shows an order and its day, a day with ad spend and no orders has a row of its own, with the spend and no order.
- A reader who may not open one of the other datasets sees the table without its columns, and nothing says they were there: not the screen, the CSV, an export or `get_page`. Without the dataset that decides the rows there is no table.
- A dimension column must have one value per row. When it splits a row into several, the table says so instead of repeating the other dataset's number. It does the same when the row key is masked to a value that rows share, such as `last4`.

`totals: true` adds a Total row. Each total is the metric over every row, read by a query of its own and never added up from the rows, so a rate or a count of distinct customers is right. Each dataset with a metric column is one more query. Search does not change the total, and a text or date metric has none. The total covers everything the filters select in the metric's own dataset, so it can include values of rows the main dataset does not have. A table refuses to join when another dataset has more rows than a table reads (50,000, or 2,000 on a public demo) and a row finds no match, since a number could be missing without a word. `mb check` refuses `totals` together with `segments` (`pages.table_totals`): a segment narrows the rows in the browser, and the total would still cover all of them.

`totals: rows` adds a Total of the rows the table shows instead. Use it when the table's rows are fewer than its filters select, such as the partners that signed this month: the total then covers those partners, not every partner. Each metric is worked out again over the rows, by one query per dataset narrowed to the rows' keys, so a rate or a distinct count over the rows is right. A share of the grand total (`percent_of_total`) reads 100% there, since its whole is narrowed to the same rows. The row is headed `Total of 16 rows`, and the CSV and the Markdown export head it the same way. The queries go out once the rows are read, so they do not count toward the Page's limit of 40. It covers at most 1,000 rows. Past that, or when the row key is masked for the reader, is a date or is missing on a row, or when the keys are too long or too large to send exactly, the table shows no Total row and says why. A total the server refuses does the same, and the rows stay. Search does not change it, and `mb check` refuses it with `segments` as it does `totals: true`.

When a policy tag denies a reader every aggregate of a column's metric, the table keeps its other columns and shows that column with empty, marked cells. The same holds for the Page's other blocks: only the withheld tile, trend tab or statement line is not visible, a pivot opens on its next metric, and a street map leaves the metric out of its picker and filters.

The CSV, the Markdown export, `get_page`, PDF and PowerPoint hold the joined columns and the Total row. The Page's CSV is one file, written from the rows on the screen. Markdown links the stored CSV of each dataset instead, since the server stores one result per query.

## Show live columns from an app

A table can show, beside its numbers, facts that only an [app with its own backend](/docs/guides/apps-with-a-backend/) knows, such as what is on order right now. The app declares them under `provides` in `apps/<name>.yml`, and `by` names the key its rows are matched on. The table takes each after its own columns:

```yaml
- table:
    rows: products.product_sku # the same field as by
    columns:
      - {metric: stock_on_hand}
      - {from: purchasing.on_order, column: units}
```

- The table is read first and stands without the app. The person's browser then asks the app for the keys of the rows shown.
- The app's columns stand together at the right in one tinted band. Its line names the app and says "live" and when it answered, with Refresh. Two apps are two bands. Below 1024 the line is a strip over the cards and each card holds the values in a tinted part.
- While the app is asked the cells hold grey bars. "None" stands where the app answered `null`. A row or a column the app leaves out, or answers with an empty text, stays empty. A date is written in words, and a timestamp in the reader's own time. An app that does not answer is said once in the band, with Try again, which asks again for the parts of that app that did not answer. Refresh asks all of them.
- To restyle these parts, target `[data-mb-live="source"]`, `"band"`, `"cell"` or `"tile"` in `styles.css` (`mb help styles`).
- A live column has no sort, filter, total or comparison. It is not in a CSV, the Markdown export, `get_page`, a PDF or a scheduled message. A CSV, the Markdown export, `get_page` and a PDF say which app's columns are missing: a table's CSV in the heading of an empty column after its own, the CSV of tiles in a line after them. The exception is the CSV link a drawn table's drawing reads: where that link is the stored result's own file, the file holds no note.
- Who lacks the app's permission sees the table without it, and the page says once, under the first block that lost something, "What comes from Purchasing is left out here: you don't have access to it." Where the page still shows something of that app, the line starts "Some of what comes from Purchasing". So do an assistant, an API key, a demo visitor and an admin viewing as someone.
- The table keeps at least one metric column. A table with `draw` takes live columns as any table, and its drawing gets them in its data. A table with a list of `rows` takes none yet, and neither do drawn tiles, a chart or a header.

A `kpi_tiles` block takes one as a tile, after its own metrics, such as `{from: purchasing.ad_spend, column: today}`. A part without `by` is one figure on any page. A part with `by` stands on the entity page of that field and shows the open entity's value. A live tile has no comparison, sparkline, breakdown or link.

## Switch a table between groups

Give `rows` a list and one table answers by channel, by country and by customer type. The reader switches with buttons above it, and the metric columns stay the same:

```yaml
- table:
    rows:
      - dimension: fct_orders_base__orders.channel
        button: Channel
      - dimension: fct_orders_base__orders.shipping_country_code
        button: Country
        link: "countries/[country]"
      - dimension: fct_orders_base__orders.customer_type
        button: New or returning
    columns:
      - metric: total_net_sales_excl_vat
        change: percent
        change_min: 1000
      - metric: number_of_orders
        change: number
      - average_order_value_excl_vat
    sort: total_net_sales_excl_vat.change
    totals: true
```

- The list holds 2 to 6 dimensions, and the table opens on the first. Each may set its own `label` and `link`. `button` names it on its button, and left out the dimension's own name does. An entry may also be the dimension alone, such as `- fct_orders_base__orders.channel`.
- Only the chosen group is read. Pressing a button reads that table again and nothing else on the Page.
- The choice stands in the address as `table.<first dimension>.by=<dimension>`, so a shared link, a saved view, the CSV, an export and `get_page` all follow it. A second table that opens on the same dimension is `table.<first dimension>.2.by`.
- Every dataset in the table must hold every dimension on offer. Otherwise `mb check` refuses with `pages.table_dataset`. A reader who may not open the dataset that decides a group's rows does not get its button.
- Such a table has metric columns only, no `segments`, and under `actions` only those that start from nothing (`pages.table_splits`).
- Each metric must give every group the number it has when narrowed to that group. `mb check` proves it and refuses with `pages.table_dataset`, naming what stopped the proof and a form that passes. It reads facts that reach the dimension through active many-to-one or one-to-one joins of one column, a value alone between brackets or commas under `| with_relationships(...)` on the joins its pins leave, a balance on a calendar's last day kept with `keep_grains(<calendar>)`, and a dimension that is a column or `@sql` of its own columns with `case when then else end`.

The largest group wins every ranking by size. `change` on a metric column adds its change beside it, against the comparison the reader picked, and works in a table with one `rows` too:

- `change: percent` shows how far it moved in percent, and `change: number` by how much. A rate moves in percentage points either way. The colour follows the metric's `direction:` tag. The column's heading reads only the comparison, such as "vs last year", since it stands beside its metric; hovering it, and a screen reader, give the whole name.
- `change_min` goes with `percent`. A group whose comparison number is below it shows no percent and sorts last, so 2 orders growing to 6 do not top the list.
- `sort: <metric>.change` opens the table on the biggest change. Readers can sort by any heading, the change too.
- The change of a balance read on a calendar's last day is the balance on the comparison period's last day. Its metric's date in `semantic/metric_values.yml` must be a date of that calendar, or `mb check` refuses with `pages.table_change`.
- A group with nothing this period but something in the comparison period still has its row, since a group that fell to nothing is what the column is for.
- Without a comparison period the change columns are not there. Each dataset with a change is one more query, and one more again with `totals`. While the period is still running each of those is sent twice, for the comparison and for the period's complete days. The second one does not count toward the page's 40 queries.

## Fold a row out into a finer dimension

`breakdown` lets a reader open a row and see its parts under it, such as the new and returning customers of a country. The parts have the same columns:

```yaml
- table:
    rows: fct_orders_base__orders.shipping_country_code
    breakdown: fct_orders_base__orders.customer_type
    columns:
      - metric: total_net_sales_excl_vat
        change: percent
      - number_of_orders
```

- The row keeps its own number: the metric for that row, never a sum of its parts. Each part is the metric narrowed to the row and that value. A `percent_of_total` part is its share of the same whole as the row, never 100%, so a `'row_total'` is refused.
- Nothing more is read until a reader opens a row. The first one opened reads the parts of every row in one query, or two with a `change`, so the next rows open at once. Neither counts toward the Page's limit of 40.
- Open rows stand in the address, so a shared link opens the same ones. An address too long to send drops the rows opened first. "Open all" opens every row.
- An export shows the rows the reader has open, each followed by its parts. Where rows stay closed it says for how many, since nobody can open a row in a file. PDF and PowerPoint show what the screen shows. Where your access does not cover the parts, the file says why under the row. Markdown and `get_page` name the part in a second column, quote what the table says about the parts under it, and link a CSV of every row's parts.
- The CSV downloaded from the table holds the parts too once a row is open, all of them and not the first 50. Its first column, `level`, tells the lines apart: `parent` is a row whose parts follow, `closed` a row without them, `part` and `overlapping_part` a part, and `total` the Total row. Sum `part` lines only for a metric that adds up, such as sales. A count of distinct customers or a rate does not: one customer can be in several parts. Never add up an `overlapping_part`. With every row closed the file is the one it always was.
- Agents open rows by their key with `table.<section>.<block>.open`, both counted from 0 on the Page as they see it: `--filter table.0.1.open=DK` on `mb page export` opens one row of the second block in the first section, and `filters` of `get_page` takes the same key. `table.0.1.openall=1` opens every row, and `table.0.1.closed=DK` closes one of them again. The Markdown says which key to use. A place without such a table is refused with `pages.open_not_offered`. A PDF or PowerPoint with too many open rows or filter values for the address it is drawn at is refused with `pages.filters_too_long`: do what its `suggestion` says, or export Markdown.
- An open row shows its first 50 parts in the table's order, then how many more there are.
- There is one level. A part does not open, and it has no link of its own.
- In a table with a list of `rows`, write `breakdown` in the entry it belongs to. An entry without it does not open.

`mb check` works out how the two dimensions relate, and the table says what that means for the numbers:

- **Each row has one value**, such as a customer's type. The parts of a metric tagged `rollup:sum` add up to the row. Where they do not, the table says so under them with both numbers, once it has read the rows again and found them unchanged. A `rollup:distinct` metric, such as customers, can count one thing in several parts, and the table says that too. A metric without a `rollup:` tag is said to be not checked. A rate or an average gets no word.
- **Each row can have several values**, such as a store's services, held in a model with one row per store and service. A store with two services is in both parts, so the parts can add up to more than the row. The table says that under them and never adds them up. Two rows for the same store and service count once.

It refuses what it cannot prove:

- `pages.table_breakdown_dataset`: a metric that does not split by both dimensions at once, with what stopped the proof. A column's own `where` counts: every table the metric reads must reach its field. For a dimension with several values that includes:
  - a join written `'one_way'`, which would repeat the row's number in every part
  - a join from the metric's own rows written without `'one_way'`: beside a page's filter on the finer dimension, the parts would lose the page's period. Writing it changes the join for every metric of the dataset
  - a metric read on one day, such as a balance or the latest number
  - a metric that changes those joins itself, or leaves the finer dimension out
  - a model whose filter reaches the metric and the finer dimension apart, such as the calendar, where the page's period would hide the parts dated outside it
- `pages.table_breakdown_fan_out`: more than one many-to-one join leads from the finer dimension to the rows.
- `pages.table_breakdown_same`: the finer dimension is the rows' own.
- `pages.where_is_breakdown`: a column's `where` is on the finer dimension itself, so every other part would be empty.
- `pages.table_breakdown_unsupported`: `segments`, an action that starts on a row, a dimension column or a metric of another dataset than the table's, or a table with no metric column.

## Open an app from a table row

A row's name can open the thing it names in an [app with a backend](/docs/guides/apps-with-a-backend/). The app's file says where, and which column holds the key:

```yaml
# apps/purchasing.yml
opens:
  supplier: {path: "/suppliers/{key}", entity: suppliers.supplier_id, permission: see_orders}
```

```yaml
# a page
- table:
    rows: suppliers.supplier_id
    label: supplier_name
    columns: [purchase_value]
    open: {app: purchasing, name: supplier}
```

- The entry has an `entity`, a model's unique key, and the table's `rows` are that key. Its path holds `{key}`. The key is written there as one segment, so it cannot leave the path.
- Who holds the entry's `permission` gets the link. Everyone else reads the same table without it, and so does everyone while the app is paused.
- A masked or empty key has no link. A column with a policy tag needs `unmask: [tag]` on the entry, and then each reader's own right decides.
- A printed page, a PDF and a preview draw no such link.
- `open` does not go beside `link`, `filter`, `draw` or a list of `rows`, and an HTML report cannot use it. `mb check` refuses each with what would pass.

## Act in an app from a table row

A row can also ask an app to do something, such as approve the order it stands for. The app's file says what the row's key is, and the action goes on the table as any other:

```yaml
# apps/purchasing.yml
operations:
  approve_order:
    path: /metrics-book/operations/approve_order
    object: purchase_order
    permission: edit_orders
    entity: purchase_orders.order_id
```

```yaml
# a page
- table:
    rows: purchase_orders.order_id
    columns: [purchase_value, purchase_orders.note]
    actions: [approve_order]
    fill:
      approve_order:
        amount: purchase_value
        comment: purchase_orders.note
```

- Who holds the operation's `permission` gets the button. It opens the panel every action has, which says where the request goes and asks once more before it sends.
- The row gives its key. The person types the action's fields, unless `fill` says which columns of the table they start from.
- `fill` is by action, then field, a column as `columns` names it. The example is for an action with a number field `amount` and a text field `comment`. Nothing is matched by name. The person sees each value and can change it, and what stands in the panel is what is sent. Where they change a filled value, the panel says so under the field, such as "100 to 120", until it is changed back.
- An action with a handler that a row offers takes `fill` in the same way, with the same rules for columns and values. If the person may change it, it is a field; if it must be what our data says, the api reads it: name that column under the action's `from_row`, never in both. The panel lists those under "Also sent from this row", and the person confirms them. Where the person may not do the action on that row, the panel says so in one sentence, with no field and no button to press. A column with a policy tag never fills a field of such an action, whatever its `unmask` says, because a filled value is kept with the send and in backups for good, while a value under `from_row` is deleted when the send ends: list the column there instead. An action that sends one operation, writes a record or starts from nothing has no `fill`, and neither has an app's operation without an `entity`.
- A column that is masked for the person, or empty on the row, leaves its field empty. So does a value a `choice` field does not list, and a `date` field's value that is not a plain date. A number stands as the row holds it, not rounded or formatted, so a percentage fills as its ratio: a cell that shows 12.3% fills 0.123. A `number` field stays empty where its value would be rounded on the way, such as a 19 digit id.
- The values are taken when the panel opens.
- A column that fills is a plain metric or dimension column: not a live, change or record column, not one limited by `where`, not the row's key, and not one that `segments` give several values for one row. A `bool` field is never filled, and a `number` field takes a numeric column.
- The key is checked at every press against the rows the person may see. A column with a policy tag needs `unmask: [tag]` on the operation, and then each reader's own right decides. That holds for the key and for every column `fill` names, dimension or metric. A filled value is kept with the send and in backups for good, also a tagged one. A row whose key is masked says so in place of the button.
- `mb check` and `mb build` refuse a `fill` column whose tags are not all under the operation's `unmask`, and for an action with a handler any tagged column. A tag a later run adds counts too: the field then opens empty. So does a metric's field in a project with policy tags from the moment a new run is served until the catalog has synced it.
- While the app is paused, the row says that instead. When the app, or what the person may do in it, has changed since the Page was drawn, nothing is sent and they are told to reload.
- The app's own server decides for each object, such as refusing an order that is already closed.
- Only a table whose `rows` are the operation's `entity` offers it, never one with a list of `rows` or `draw`. `mb check` refuses the rest (`pages.app_action`).

## Narrow the Page from a table row

Give a table `filter:` with the name of a filter of `shell.yml`, and a press on a row's name narrows the whole Page to that row, as choosing it in the filter bar would:

```yaml
filters: [market, period]
sections:
  - blocks:
      - table:
          rows: dim_markets.market_name
          columns: [net_sales]
          filter: market
```

- The press sets the filter to the row's value, the stored one and not its label, and a second press on the same row takes the filter off. The row that holds the filter is marked pressed.
- It is the filter bar's own value. The chip shows it and can change or remove it, every block of the Page reads it, a link or a saved view carries it, and Back undoes the press. Every other value in the address stays.
- The Page must list the filter, and `rows` must be the filter's dimension. `mb check` refuses a filter the Page does not list (`pages.click_filter_unknown`) and one on another dimension (`pages.click_filter_dimension`), and suggests the one that fits.
- With a list of `rows`, write `filter` in the entry it belongs to, such as `{dimension: dim_markets.market_name, button: Market, filter: market}`.
- A row either opens an entity Page or narrows this one: `filter` beside `link` is refused (`pages.click_filter_with_link`).
- A press only narrows, to a row the reader already sees. A row with no value, or whose value is masked for the reader, has no button. The rows behind a number still open as before.
- A drawn table (`draw`) has no such press; its [row menu](#open-a-rows-menu) sets the filter. One that listens with `mb.onData` and has a `link` opens a row's Page with `mb.open(key)` (`Anfra.block.open(key)` in the SDK) when the reader presses.
- In an HTML report the same idea is `app.mapCrossFilter`, as `mb help reports` describes.

## Open a row's menu

A right click on a table's row opens a small menu, headed by the row's name, with what that row can do. The menu key and Shift and F10 open it for the keyboard, a held finger opens it on a touch screen, and on a phone each row has a button at the end of its name. You declare nothing: the menu comes from what the table and the Page already say.

| Item | When it is there |
|---|---|
| Open | The table has a `link` or an `open` the reader may use. |
| Split by | The table has a `breakdown`, which opens in place, or the Page lists other filters on fields the table's dataset can split by. At most four of those, which open in a sheet at the side. |
| Show over time | The table follows the Page's period and has a metric with a date whose number is the row's own. |
| Show the rows behind | The number under the pointer, or the row's first number that has rows, opens them. |
| Filter the page to | The Page lists a filter on the `rows` dimension. The table needs no `filter:`, and it works beside `link`. |

- The sheet at the side follows the Page's filters, period and comparison, and adds the row. It has the table's metrics to choose from. It shows nothing the reader could not see by filtering the Page.
- A trend and a split are of the number in the row, looked at further. So they leave out a metric that means something else once the Page holds only that row: a brand's 12% of sales would read 100%. A share of a total, a running total, a comparison with another period, the value of a latest day and an average of totals are left out, and so is every metric Metrics Book cannot read to be safe, one from a dataset with row rules, and one the table reads on another date than its own. Sums, counts, averages and medians of rows are in, with the ratios and differences made from them, also rounded (`round`), kept back for few cases (`case`) or held off a division by zero (`nullif`).
- A table of every date (`period: false`, or one that says "All dates") has no trend, as its numbers are not the period's. Its splits read every date too.
- Where two rows share their first value, the menu and the sheet name the others as well, such as "DK, Web". The Page is still filtered to the first alone.
- Where a metric does not follow one of the Page's filters, the sheet marks it beside the name, as the table does.
- An item that cannot work for a row is left out. A row with no items keeps the browser's own menu, and so do a link other than the row's own, a field and selected text.
- A row whose value is masked or withheld has no menu.
- A drawn table (`draw`) has the menu where its script marks each row it draws with the row's key: `line.dataset.mbKey = String(row[data.key])`. It works from drawing contract 1.10. The script sends only the key and the place; the Page writes every item. A key must name one row, so two rows with the same key have no menu. A drawn table splits by its `breakdown` in the sheet, and an item of its menu takes a press once it has been on the screen for half a second.
- The parts under an opened row, a pivot and a map have no menu. Nor does a print, a file, a picture or `get_page`.
- Write `menu: false` on a table to keep the browser's own menu on its rows.

## Show places on a map

A `map` block draws one point per place, sized and coloured by a governed metric under the page filters. Name the dimension with one value per place in `points`, and its `latitude` and `longitude`. Both must be dimensions of the same model, and so must the optional `label` and `category`.

```yaml
- map:
    points: stores.location_id
    latitude: stores.latitude
    longitude: stores.longitude
    label: stores.store_name
    metrics: [number_of_store_visits, store_conversion_rate]
    category: stores.store_type
    views: [points, heatmap, clusters]
    compare: true
    link: stores/[location_id]
```

The reader picks a metric, or the category to colour points by it, and a view. Points show each place as a circle whose area follows the metric. Heatmap weighs each place by the metric. Clusters gather nearby places and regroup as the reader zooms. Changing the view keeps the reader's zoom. With `compare: true` the page's comparison period appears as a second map beside the current one; the two zoom and pan together and share one scale. Beside the map, or under it on a phone, the block counts the points in view and lists the top 10 by the metric. It never adds a metric up across places, since a metric need not add up. A text or date metric shows its value as text and leaves every point the same size. The query leaves out places without a latitude or longitude, so the Markdown table lists the same points. A place whose coordinates fall outside the globe is left out of the map, and one sentence says how many. When a map holds more points than it may show, it shows the highest first, says so, and counts the points in view as "At least". The public demo shows at most 2,000 points. The map's CSV holds one point more than a capped map shows. Points on either side of the antimeridian (longitude 180 degrees) do not cluster together, and the count in view never spans it.

Set `dataset` when several datasets hold the points and metrics. `mb check` refuses a map that no one dataset can answer with `pages.map_dataset`, and suggests the dataset to use. Markdown exports and the MCP tool `get_page` show the map as a table of its top 50 points by its first metric, with a link to the CSV of every point the query read when the page allows CSV.

### Lay a heat under the points

A map with `places` can also show what each point is made of, such as what each city buys more of than the others:

```yaml
- map:
    points: cities.city_id
    latitude: cities.latitude
    longitude: cities.longitude
    label: cities.city
    metrics: [total_net_sales, average_order_value, number_of_orders]
    mix:
      by: products.category
      label: Buys more of
      at_least: 5
    count: { metric: number_of_orders, label: orders, at_least: 30 }
    places:
      - name: Copenhagen
        bounds: { west: 12.48, south: 55.61, east: 12.66, north: 55.73 }
```

`mix.by` is a dimension of the map's dataset, and the first metric is split by it, so that metric must add up: it carries `rollup:sum`, or `mb check` refuses with `pages.map_mix`. The reader picks the label beside the metrics. Each point then takes the colour and icon of the value whose share there is furthest above its share of all points together, and shows by how much, in points. A value that is 30% of one city's sales and 20% of all cities' is `+10.0 pp` there. Shares compare a small city and a large one alike, where a map of totals would only show which is bigger. An open point lists every value with its share and a bar to the right or left of all points together.

A point where no value stands `at_least` points above all points together (3 unless you set it) is grey and reads "Close to average".

The average or the mix of a handful of orders looks like a finding and is mostly chance. `count` names one of the map's own metrics that says how much each point rests on. It shows beside every point in the list, as `536 orders`, so it gets no button of its own; it stays under Filters. As the first metric it is a choice like any other. A point with fewer than `at_least` (30 unless you set it) turns grey, goes last in the list and reads "Too few to compare" where a rate, an average or the mix would stand. Amounts and counts always show. `mb check` refuses a count that is not among the map's metrics with `pages.map_count`.

On a map without a `category`, two to four choices stand as buttons on the map, or as a menu on a phone; more of them, or a map with types, are chosen under Sort by.

The mix is one query of its own, read after the map has opened and up to 10,000 rows (2,000 in the public demo), so it does not slow the page down. It has no comparison period. The map without stored streets leaves it out, and so do the page's PDF, PowerPoint, Markdown and `get_page`. A block's own Download image and CSV show it as the reader has it.

A map can show where one thing gathers and where another stands: where customers live as heat, and the stores as points on top. Add `heat:` with its own places and one metric:

```yaml
- map:
    points: stores.location_id
    latitude: stores.latitude
    longitude: stores.longitude
    label: stores.store_name
    metrics: [number_of_store_visits]
    link: stores/[location_id]
    heat:
      points: customers.customer_id
      latitude: customers.home_latitude
      longitude: customers.home_longitude
      metric: number_of_customers
```

`points`, `latitude`, `longitude` and the optional `label` must all be dimensions of one dataset, which may be another than the points'. `metric` is a metric of that dataset, or `dataset.metric`. Set `dataset` when several datasets hold the heat's places.

The heat reads the page's filters, and its period where the metric has a date. It never reads the comparison: on a map with `compare: true` it lies under the current period's half. Each place weighs its value against the heaviest place, as the heatmap view weighs points, and small groups are drawn as they are, with no floor. A place without a value, or with zero, adds no heat, so the heat's places may share a model with places the metric does not count. The points stay on top with their colours, labels and links, and the heat lets every click and hover through. Under the map, or in a street map's bar, a legend shows the heat's colours and its metric's name; pressing it turns the heat off and on. The heat uses the street map's yellow to red in light and dark, so it reads apart from the points' own colours.

The heat is one query of its own in the page read, so it counts in `mb pages plan` and towards the page's 40 queries. It caps by itself, as the points do: 5,000 places, or 2,000 in the public demo, keeping the heaviest, with a sentence under the map when it cut. A reader who may not open the heat's dataset gets the map without it and no word about it, as a table leaves out a column. A reader who sees the heat's latitude, longitude or metric masked gets the points and a sentence that the heat is not shown. A map without points draws no heat either, and says so when the heat has places.

Without `views`, the map is the heat with the points over it, and shows no view picker. The points keep their own metric picker, `category` colours, `label` and `link`; the heat has its one metric and needs no picker. With `views`, the picker switches the points alone, between points and clusters, and the heat stays under either. A heatmap of the points would hide the heat, so a map with `heat` has no heatmap view.

`mb check` refuses a heat whose fields no one dataset holds, or whose dataset cannot answer its metric, with `pages.map_heat_dataset` and a suggestion that passes. It refuses `heatmap` in the `views` of a map with `heat`, and `heat` beside a `draw` script, with `pages.map_heat_views`. Markdown exports and `get_page` add the heat's top 50 places by its metric as a second table under the points.

Without `places`, the basemap is Natural Earth's world countries at 1:50m, bundled with the web app. It has no streets or city detail, so zoom stops where it has no more: two pixels to each step of its grid, so the limit depends on the map's width: a narrow map of Europe stops near zoom 40, a wider one sooner.

### Show streets

List the places the map is about in `places`, and the map shows their streets, water, parks and district names:

```yaml
- map:
    points: stores.location_id
    latitude: stores.latitude
    longitude: stores.longitude
    metrics: [number_of_store_visits]
    places:
      - name: Lisbon
        bounds: {west: -9.25, south: 38.68, east: -9.08, north: 38.80}
      - name: Porto
        bounds: {west: -8.70, south: 41.12, east: -8.55, north: 41.19}
```

The map opens on the first place, and a picker flies to the others. Set `opens: everywhere` to open on every point instead, such as when the page asks where something goes wrong. It fits the points closely when they all lie in the listed places, and shows the land around them otherwise. When the page's filters leave the open place empty, the map moves to where the points are. The chosen place is kept in the page's address, and a PDF or PowerPoint opens on it.

The heatmap goes from yellow through orange to red. Red is the busiest area of the whole map at the zoom you are at, also when that area is off the screen, and every other area is coloured against it. An area grows warmer with the values in it and with how many points stand close together. A point weighs the square root of its value, so one very large point does not hide the rest. Under a metric without numbers the heat stays faint.

Beside the map, or in a sheet over it on a phone, a list shows the points in the area on screen and changes as the reader pans and zooms. On a phone, a finger on the list or an open point first raises the sheet, and then scrolls what it holds. The reader can search it by name, choose a category, sort it by any of the block's metrics, and set a lowest and highest value for each. Opening a point shows its number and, with `link`, the linked page's own blocks in the same panel. Without a `link` or a `mix`, a small card with the name, the number and the category takes the list's place. The button in its top right corner opens the map in full screen; the same button or Escape brings the page back. A browser without WebGL 2 shows the plain map instead.

To make the whole Page a map, set `layout: fill` on it and give it the map as its one block:

```yaml
page: Store map
layout: fill
filters: [period, {name: country, show: always}]
sections:
  - blocks:
      - map:
          points: stores.location_id
          latitude: stores.latitude
          longitude: stores.longitude
          metrics: [number_of_store_visits]
          places:
            - name: Lisbon
              bounds: {west: -9.25, south: 38.68, east: -9.08, north: 38.80}
```

The map then fills the window beside the menu, under one slim bar with the title, the filters and the Page's buttons. Its list already has a search, the filters by value and the CSV, so such a Page rarely needs a table. `mb check` refuses a map with neither `places` nor a `draw` script, and anything beside the map, with `pages.fill_layout`. A PDF, a PowerPoint and Present draw the map as on any Page.

Set `image` to show a small photo of each point in the list:

```yaml
    image: store_photos.thumbnail_image
```

It names a dimension of the map's dataset whose value is the picture itself as text: `data:image/webp;base64,` and the image, or the same with `png` or `jpeg`. A thumbnail of 120 by 90 pixels takes a few thousand characters; the map ignores anything past 200,000. The photo may sit in a model of its own with one row per point, so other queries never read it. The browser reads photos only for the points the list shows. A point without one shows an icon for its category.

Give 1 to 30 places, each with its own name of at most 60 characters and bounds of 0.01 to 5 degrees on a side. `mb check` refuses a name used twice, bounds that are turned around and a side outside those limits with `pages.map_places`.

The tiles are cut from OpenStreetMap by the `map_tiles` job and served by your own stack, so opening a page never loads anything from another site. After a deploy that adds or moves a place, the running worker fetches them when it is next idle, which takes seconds for a city. Until then, the map shows no streets. The job keeps the set for 90 days and then fetches a newer one. All the pages' places share one set, up to `MAP_TILES_MAX_BYTES` ([settings](/docs/deploy/vm/)) and 1,000,000 tiles; `mb check` counts the tiles and refuses places that need more with `pages.map_places`.

Every street map shows "Protomaps © OpenStreetMap" in a corner, with a link to each, in PDF and PowerPoint exports too. The credit cannot be turned off: OpenStreetMap's contributors made the map and its license requires the credit, and Protomaps builds the tiles.

Anyone who can sign in, and any visitor where you allow anonymous access, can read the tiles and district names of every place you list, whether or not they can open the page. They hold only public map data, but do not list a place whose location is secret. Protomaps, whose server the tiles come from, can also see which areas your project downloads.

## Let a reader act on a row

In the ecommerce project, open **Orders** under **Operational**. Its table in `pages/operations/orders.yml` has `link: operations/[order]` and lists `add_order_note` under `actions`. The row opens `pages/operations/[order].yml` using the stable order key. The detail Page's title is the human-readable order number, the line under it comes from `header:`, and its `records` block displays note history.

To build a similar flow, put the record type and its stable key in `records/TYPE.yml`. Declare the form fields, role list and record target in `actions/NAME.yml`. Set `confirm: true` to ask for confirmation when the reader submits the form, or when a script runs the action with `mb.action`. It defaults to false. Reference that action by file stem in the Page. The caller needs the action's role and the required entity data and record access. The ecommerce action is available to `admin` and `sales_viewer` with the required access. Open a sample order and use the last segment of its Page URL, decoded as needed, in place of `ORDER_KEY` below.

```sh
mb actions list --json
mb actions run add_order_note --entity-key ORDER_KEY --field "note=Check fulfillment status" --dry-run --json
```

Dry-run applies server authorization and input checks and writes a dry-run audit entry. Submitting the real action writes the note to the operational database. To queue a request to an external system, use `target: {connection: NAME, operation: OPERATION}`. Define the HTTPS origin, secret names and allowed operation, method and path in `connections/NAME.yml`. Use `mb actions run --help` for the action inputs. For an external action, the operator provisions the declared secrets and activates delivery for the deployment. See [deployment preparation](/docs/deploy/#project-step-5).

### What an action can send

An action with a `connection` target sends one `GET`, `POST`, `PUT`, `PATCH` or `DELETE` to the declared path. The body is `{"action": ..., "entity_key": ..., "fields": ...}`; a `GET` and a `DELETE` send none. A path may hold `{entity_key}`, the row's key, or `{field}`, each sent as one encoded segment. No field is named `entity_key`. A press from a table's row sends the row's key, and the api reads it as a value of the primary key of the entity's model. So a table lists an action with an `entity` only where `rows` is a dimension of that model and the table's key is its primary key; a table that links by another name or has a breakdown is keyed by `rows`, so there `rows` is the primary key. Where the model has no primary key, `rows` is the `entity`. `mb check` refuses the rest (`pages.app_action`), and warns of an action that writes a record on such a table (`pages.record_key`). A row whose key is masked for the person has no button. An action that sends a `DELETE` sets `confirm: true`. The screen says whether the request was accepted; a declared `result` comes back to the person who asked, in the same panel, under Sent and in `mb actions status`. The page Sent and `mb actions sent` list what you sent, and an administrator sees everyone's there. The name shown on the page Sent is today's, looked up for whoever reads it; the key is what was sent, and the audit keeps the key alone. A press sends once: after a lost answer, run `mb actions run` again with its `--press-id`. `mb help actions` has the rest: creating and reading without a row, `within`, handlers and deletes.

`does` says what the action does: `create`, `read`, `update` or `delete`. Left out, a `DELETE` is `delete` and anything else is `update`. A `read` may use only an operation that reads: a `GET`, or a `POST` with `reads: true` under `allow`. A `create` starts from no row, and so does a `read` without an `entity`. No row rule can narrow those, so `mb check` asks for `within: markets` on a field, which holds what is typed to the person's own `markets` and needs `required: true` beside it, or for `unscoped:` with the reason why everyone with the role may. The service must apply the value: Metrics Book holds only what may be typed. So `within` counts only where the value is sent, which for a `GET` or a `DELETE` is in the path, as in `/markets/{market}/products`. A `read` of a row needs `{entity_key}` there in the same way. `uses` lists the operations an action may call, and `result` declares a table that it gives back, of at most 1,000 rows from an answer of at most 64 KiB. `mb help actions` explains each with an example.

An action that starts from nothing has a button in one of three places. List it under `actions:` of a `table` or a `records` block, and the button stands at the right over that block. List it under `actions:` of the page itself, beside `title:` and `sections:`, and it stands with the page's own buttons, under More actions on a phone. The first create listed is the filled button. A lookup (`does: read`) changes nothing, so its button is outlined wherever it stands. On a phone a table or records block has one row: the first action listed, and More actions with the others, the download and the large view. A button has room for about 28 characters of the label: a longer one is cut, and `mb check` warns (`actions.label_long`).

```yaml
title: Products
actions: [create_product]
sections:
  - blocks:
      - table:
          rows: products.name
          columns: [{ metric: sales, dataset: shop }]
          actions: [create_product, look_up_rates]
      - records: { type: product_note, actions: [look_up_rates] }
```

Only whoever may run the action sees its button. An action that starts on a row cannot stand on the page or on a `records` block: `mb check` refuses it with `pages.action_needs_row`. A table lists both kinds, and puts the ones about a row on each row.

The panel's title says the row by its name, and its key stands on the line below; a row with no name is titled by its key. The name is the `label` that the entity's page gives, else the one `label` that the tables of those rows have, and `mb check` warns where there is none (`actions.row_unnamed`) or two differ (`actions.row_names_differ`). It is read as the reader: a masked name says "name hidden from you", and a row they may not see is refused. A key that no row has yet goes on by its key alone, and the api says that it is not in our data yet. Where a row rule is on that data, or the action needs the row, it is refused as a row they may not see.

The panel shows what the action gave back. After a create it lists the declared `result` first, with a link that names the site it opens, then what you sent, and Create another opens an empty form. Where the action names an `entity`, the panel says that the new row is in your numbers only after the next load. After a read the fields stay over the answer, so the reader can ask again, and a table can be copied or saved as CSV. A `decimal` column shows one number of decimals, the most that any of its values has; the copy and the file hold each value as it came. The answer is kept for 24 hours, also under Sent, for the person who asked alone. An administrator sees there that an answer was given, and not what it was.

An action that takes several calls has a handler: `target: {connection: shop, handler: add_product}` names `handlers/add_product.py`, a short Python file with `def run(action, call)`. It decides which of the operations under `uses` to call, in which order and with which body, and ends with `action.done(...)` or `action.fail("...")`. It may call up to four connections. The sender makes every call. The handler runs apart from it, without network, files or secrets, and secrets are taken out of the answers it reads. When a call that writes was made and the handler did not reach its end, the person is told to check the service, and nothing is sent again. `limits` sets how long and how much one run may take. List `steps: [Create the product, Add the pictures, Publish]` in the action's file and name each with `action.step("Add the pictures")` as it begins: the panel and the page Sent then show what is finished and what is running, and of a run that broke off the last step that finished, in those words. Where a service needs minutes, end the run with `return action.again(after=30, state={"job": job_id})` and allow it with `waits: {pause_seconds: 10, wakes: 20}` in the action's file: the handler is run again after so many seconds with `action.state`, the person sees "Looks again at 14:20" and can close the panel, and their access is asked again before each run. Pausing the app or the connection ends it at its next look. Where a run can stop halfway, end it with `return action.fail("The shop refused the pictures.", resume=True, state={"product": product})`: the person reads what is done already and gets a button Continue, in the panel and on Sent, for 24 hours. It shows what goes again and what of the row changed since, and then the handler runs once more with `action.state` and does the rest. After a call that got no clear answer there is no Continue, since nobody knows what was done, and none where nothing was done, since starting again is the same. Every handler has a test in `tests/actions/<name>.yml`, and `mb actions test <name>` runs it without sending anything. `mb check` runs it too when the action, its handler or a connection it calls changed. In a create or a read without `unscoped`, each call has to carry the values typed in the fields with `within`, or the row's key.

A request leaves only while the person who asked for it is not suspended, still holds the roles they asked with and has the same assigned values: any change to them ends it, a raised limit too. It also stops when they signed out everywhere, set a new password or had that sign-in of `mb` revoked. A service account's request stops when the key it asked with was revoked. The same is asked before each run of a handler that waits, and at Continue. A stopped request ends as failed with the reason `access_changed`, and the panel says that access or the sign-in changed and to press again. An action with a policy of its own, or with a `within` field, is asked about again just before it leaves, with the row as it is then. One person, or one service account, may have 20 requests waiting, those whose handler waits to look again included, and run 120 actions a minute, dry runs included. Over a limit the answer is `rate_limited` and says when to try again.

A connection with one secret needs nothing more: a name ending `__TOKEN` is sent as a Bearer token, `__API_KEY` as `X-API-Key`. Anything else is written under `auth`, with up to eight secrets named `CONNECTION__<NAME>__<SOMETHING>`:

```yaml
# connections/crm.yml
kind: http
origin: https://api.crm.example
secret_names: [CONNECTION__CRM__TOKEN, CONNECTION__CRM__SIGNING_KEY]
auth:
  headers:
    - {name: Authorization, prefix: "Token ", secret: CONNECTION__CRM__TOKEN}
  sign: {scheme: standard_webhooks, secret: CONNECTION__CRM__SIGNING_KEY}
headers:
  Idempotency-Key: "{send_id}"
allow:
  - {operation: create_task, method: POST, path: /tasks}
```

| `auth` key | Sends |
|---|---|
| `headers` | each secret in the named header, after its `prefix` |
| `basic: {username, password}` | Basic auth; `password` may be left out |
| `url` | the secret is the whole URL, as for an incoming webhook. It must be on `origin`; only its path and query are used, and `allow` entries have no `path` |
| `query: {name, secret}` | the secret in the address, after the path. The service's own logs may keep it, so `mb check` warns |
| `client_credentials: {url, client_id, client_secret}` | the token the service gives for an id and a secret, fetched for each send |
| `jwt: {algorithm, key}` | a token signed with a private key, or with `exchange: {url}` the token it is traded for. `key_field` reads the key from a JSON file, such as a Google service account |
| `refresh_token: {url, client_id, refresh_token, changes: false}` | the token the service gives for a refresh token that stays the same. `changes` has no default: a service that changes it at each use says `true`, which is refused |
| `sign: {scheme: standard_webhooks}` | the [Standard Webhooks](https://www.standardwebhooks.com) headers; the secret is `whsec_...` |
| `sign: {scheme: hmac_sha256, header}` | an HMAC of the body in `header`, `hex` (default) or `base64` by `encoding`, after an optional `prefix` |

`headers` outside `auth` are public and fixed, so `mb check` refuses a credential's name there; `{send_id}` in one is the send's id, for an idempotency key. Secrets are read only by the jobs service.

A token goes in `Authorization` as a Bearer token; `header` and `prefix` change that. Its address may be on another host, is `https` on a public one, and no operation in `allow` may reach it. The token request goes through the same checks as the call and must be answered within 7 seconds. `mb help connections` lists every setting with an example.

To see what a connection sends, write `tests/connections/NAME.yml` with made-up secrets and run `mb connections test NAME`. It sends nothing, reads no secret and shows each secret as its name. `mb check` runs it when the connection or its test changed.

Changing the origin, method, path, `secret_names`, `auth` or `headers` stops requests already queued.

A connection may say the service's name as a person reads it, such as `label: Business Central`. The action panel and the advice of a send use it. Without it the file's name is written out.

## Preview a change and check what readers get

1. Run `mb check`, then `mb dev up --core /absolute/path/to/metrics-book --json` to build and start the development stack with your edits. Open the returned web preview URL and test the Page with sample data. [Run the stack from source](/docs/guides/one-vm/#try-it-before-deployment)
2. Run `mb dev run chain --wait --json` to refresh stored previews after the build if the first chain is already complete. Jobs render light and dark PNGs when the `report_preview` account is configured and can read the Page and the requested data.
   To see your edits at one width before a deployment, run `mb page preview sales/overview --width 768 --json` on the running stack.
3. Replace `PREVIEW_URL` with the web preview URL. Sign in with `mb login --url PREVIEW_URL --json` using an eligible role. Run `mb page preview sales/overview --png --theme dark --out sales-overview.png --url PREVIEW_URL --json`. The response names `rendered_at` and `git_sha` so you can check which build produced the image.
4. Compare the live Page against `mb page export sales/overview --markdown --out sales-overview.md --url PREVIEW_URL --json`. Use `--pdf` or `--pptx` for those files. Add repeated `--filter name=value` options or `--parameter KEY` for an entity Page. Keep files with warehouse data private.

## Build a custom HTML report

An HTML app is a data app in one HTML file under `semantic/apps/`, built with anfra's Data App SDK. It reads metrics, and [saves or opens only what it declares](#save-and-open-from-an-html-app). [Data apps](/docs/features/data-apps/) compares it with a page. It fills the window beside the menu, under one slim bar with its title; the (?) beside the title opens its description, audience, owner, source file and metrics. List it in the nearest `_meta.yaml` with its name, order, audience and owner. Add a nonempty description in the HTML head. Use `mb help reports` for the SDK, metadata and palette rules, then run `mb fmt` and `mb check`. The check compiles the report's declared queries and filters. After deployment, `mb reports list --json` lists reports your credential can see. `mb reports preview PATH --theme dark --out report.png --json` downloads a stored PNG for an eligible audience role. Use the report path including `.html`. See [report interactions](/docs/concepts/report-interactions/).

### Save and open from an HTML app

Declare what the app saves and opens in its `_meta.yaml` entry:

```yaml
apps:
  product-desk.html:
    name: Product desk
    order: 1
    audience: [viewer]
    owner: sales@example.com
    actions: [add_product_note]
    records: [product_note]
    link: "products/[product]"
    links: ["stores/[store]"]
```

An HTML app or a `custom` block cannot list an action of an app (`target: {app, operation}`): `mb check` refuses it. [A Page's table](#act-in-an-app-from-a-table-row) offers one from a row, the app's own page calls `mb.action`, and `mb actions run` works.

The script calls `mb.action("add_product_note", {entity_key, fields})` and `mb.open(key)`, or `mb.open(key, "stores/[store]")`. An action that starts from nothing takes `{fields}` alone. These are the calls a `custom` block has on a Page. Both take a person's click. In both, the app asks the person to confirm every hide, every action that sends outside the stack (to a connection, a handler or an app) and every action with `confirm: true`, with everything in one dialog (what the row is called, the values, what else goes with it, and that a delete deletes), and posts to the same action service as every other save: the person's roles decide it and it is audited. Someone who is not signed in saves nothing.

A `<form>` does not submit inside the frame, so save from a button's click (`type="button"`). A refused save rejects with a message the app can show.

The script can also read what was saved. `await mb.records("product_note", keys)` answers the current records of a type listed in `records:`, for one entity key or up to 200. It reads as the person looking, with the access check, masking and audit of the screens. `mb.actions` names the declared actions that person may run, so the app can leave out a button they cannot use.

```js
const { records } = await mb.records("product_note", [sku]);
for (const record of records) {
  const line = document.createElement("li");
  line.textContent = record.fields.note;
  list.append(line);
}
if (!mb.actions.includes("add_product_note")) saveButton.remove();
```

To list records you cannot name by key, such as every open follow-up or every note on a metric in a period, call `mb.recordList`. It answers one page and a cursor:

```js
let cursor;
do {
  const page = await mb.recordList("follow_up", { where: { status: "open" }, pageSize: 100, cursor });
  for (const record of page.records) {
    const line = document.createElement("li");
    line.textContent = record.fields.text;
    list.append(line);
  }
  cursor = page.next_cursor;
} while (cursor);
```

Filters: `where`, a choice field's declared option (up to four fields); `metric` with `from` and `to` for a type attached to a metric (leave `metric` out to list across the metrics the person may read); `key` for one entity key; `pageSize` from 1 to 200 (50 by default); and `cursor`. Records come most recently updated first, as the person looking, with the same access check, masking and audit as `mb.records`. A page can hold fewer than `pageSize` while `next_cursor` is set, so read until it is null. A type attached to a metric period, such as a budget, is not listed. The same read is `mb records list follow_up --where status=open`.

A `custom` block reads its own data, so it says what its download holds. `await mb.csv(rows)` puts the Download icon on the block for an array of rows, the first of them the headings:

```js
await mb.csv([["market", "visits"], ...rows]);
```

It takes up to a million cells and 50 million characters, each cell text, a number, true, false or null.

Every other block with numbers or rows has the icon on its own, drawn or not. Tiles that share a row share one icon. A drawn pivot with several metrics is the exception, since only the script knows which one it shows: it hands its rows over with `mb.csv`.

Write record text with `textContent`, because people typed it. A `custom` block takes `records:` too. A saved record changes a metric only after a chain run loads it.
