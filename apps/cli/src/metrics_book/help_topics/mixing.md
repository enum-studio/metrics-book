# Numbers from the project beside data from an app

A page or an app's screen often needs both: governed numbers, which are metrics, and
facts only an app knows, such as what is on order right now. They can meet in three
places. Choose before you write anything.

## Ask these, in this order

1. Will anybody sort, filter, total, compare, alert on or export it? Load it into the
   warehouse, so it becomes a dataset with metrics: with a feed of the app
   (`mb help apps`), or with a pipeline for a service that is no app.
2. Does something that is saved or sent rest on both? The app's server asks for the
   numbers itself, with a declared read (`mb help apps`).
3. Is it only to look at beside a number? A live column in a page's table, or a live
   figure in a tile.
4. Does the outside part have a form or a drawing of its own, and the numbers lead? A
   view: that piece of the app as a block on the page. Where the app's work leads, it is
   the app's own screen, which reads the numbers with `mb.read`.

## Where they meet

| Place | Good for | Not for |
|---|---|---|
| In the warehouse | sorting, filtering, totals, history, comparisons, alerts, files, assistants | what happened a minute ago |
| On the screen, row by row | a live fact to look at beside a number | anything calculated over all rows |
| In the app's backend | a decision that is saved, or a heavy calculation | a figure other pages should also show |

## Jobs and the way to do each

| The job | The way |
|---|---|
| A live fact beside a number: stock and sales, with what is on order now | a live column |
| A product's page with the app's own timeline of its orders | a view |
| A list ranked by both: products that sell out before the next delivery | load it and write a metric; a live column may stand beside it |
| A tool that suggests and a person decides: a reorder screen | the app's screen with `mb.read`, and its server reads again when it saves |
| A heavy calculation done at night | the server reads as its service account, and the result is loaded back |
| Our number against theirs: sales here and in accounting | load theirs, and compare both on the same date |
| Open tickets, with each customer's sales | the app's screen, with `mb.read` by key |
| An alert, a weekly message or an assistant | load it: nobody is there to ask a live backend |

## A live column

The app declares what a page may show, in `apps/<name>.yml`:

```yaml
provides:
  on_order:
    path: /metrics-book/provides/on_order
    by: products.product_sku          # the column the rows are matched on
    permission: see_orders            # who may see it
    columns:
      units: {type: integer, label: On order, unit: units}
```

A page's table takes it after its own columns:

```yaml
- table:
    rows: products.product_sku        # the same field as by
    columns:
      - {metric: stock_on_hand}
      - {from: purchasing.on_order, column: units}
```

The table is read first and stands without the app. The person's browser then asks the
app's server for the keys of the rows shown, at most 200 at a time, with a token for that
one part. An app's columns stand together at the right in one tinted band, headed by the
app's name, "live", the time and Refresh. Below 1024 they are a tinted part of each row's
card. "None" stands where the app answered `null`; a row or a column it leaves out stays
empty. They have no sort, filter or
total, and it is not in a CSV, a PDF, a message or an assistant's answer. Who lacks the
permission sees the table without it, and one line that says what is left out. A tagged `by` column needs the tag under the
part's `unmask`, and a key the person sees masked is never sent.

A table keeps a metric column of its own, and takes no live column yet when it splits its
rows (a list of `rows`). A drawn table (`draw`) takes them as any table: the drawing gets
them in its data.

## A live figure in a tile

A `kpi_tiles` block takes a column of a part as a tile, after its own metrics:

```yaml
- kpi_tiles:
    metrics:
      - {metric: sales}
      - {from: purchasing.ad_spend, column: today}
```

A part without `by` is one figure, on any page: the page asks it with `"keys": [""]` and
the app answers `{"rows": {"": {"today": 1250}}}`. A part with `by` stands only on the
entity page of that dimension, and is asked with the open entity's key. The block keeps a
metric tile of its own. A live tile has no comparison, sparkline, breakdown or link, and
no file holds it. Drawn tiles (`draw`) take none yet.

## A view

The app declares it under `views`, and a page holds it as a block:

```yaml
- app: {view: purchasing.order_timeline, height: 400}
```

The app draws it, in a frame on its own origin, and gets the open entity's key and the
page's period and filters it lists in `takes`. It is not in a file or an assistant's
answer, and nobody sorts, totals or alerts on it. `mb help apps` has every key.

## Numbers in an app

`mb.read` in the app's page, or the server's declared read, gives the figures the person
in front of it gets on a page. `mb help apps` explains both.
