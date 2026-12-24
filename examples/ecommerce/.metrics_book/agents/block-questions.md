# Block questions

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add a data block to a page, change what one shows, or write its title or its questions.

When you add a data block (`kpi_tiles`, `trend`, `table`, `pivot`, `map`,
`waterfall`, `bridge`, `drivers`, `statement`, `profit_and_loss`, `metric_card`
or `custom`), write its `about:`, and a `title:` of at most 32 characters where
its section holds several blocks (`kpi_tiles` that share a row take none). A
title is the author's choice: search finds a block without one by its questions
and metrics.

```yaml
- table:
    title: Orders by country
    about:
      - question: Where do our orders come from?
    rows: orders.country
    columns: [number_of_orders]
```

At most 5 questions, each at most 200 characters ending with `?`. Write what a
colleague would type, not the metric's name, which search already knows; only
what a reader can see answered in the block, as it opens or after one of its
own buttons (a share per country answers no "who buys most"); no other
word for a metric or a value (that belongs in the definition); no figure. You may
draft a block's questions from its metrics and fields, and a person reviews them
in the pull request. Where a table with a list of `rows` answers a question only
after one of its buttons, add `opens: {split: products.brand}` to that row, so
search opens the table there. `get_page` prints a block's title as its heading with its
questions under it: read them before you write a query of your own. A `decision` or an `action`, on a block as on a page, is a
person's to give: never make one up. A block never takes its page's or parent's
rows. `mb check` warns with `pages.block_about_missing` and names each block and
what it lacks. When you change what a block shows (a metric, a column, a table's
`rows`), read its questions again: `mb check` warns with
`pages.block_question_stale` while they are as they were. Where `.metrics_book/conventions.md` lists block
documentation, write those sections too.
