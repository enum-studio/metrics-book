# Filters narrow each other's lists

18 December 2026. Proposed, not built.

After a reader chooses a category, the subcategory filter lists only that
category's subcategories. Only the lists change. The page's query, its
address and its numbers stay as they are.

## When one filter narrows another

A chosen filter A narrows the list of filter B when both are dimension filters
on the page's bar and, in the dataset that lists B, A's field is an attribute of
B's rows: A is on B's model, or B's model reaches A's model through active
many-to-one or one-to-one joins.

- Choosing a category narrows subcategories and products. On one products
  model, a subcategory narrows categories too.
- A filter never travels from the many side back to the one side, two-way
  joins included. Delivery status, on orders, does not narrow a country list,
  and a category does not narrow sales channels through the order lines.
- The period and the comparison narrow nothing. A list is never "what sold in
  this period".
- Several narrowing filters all apply. Their defaults count, since they filter
  the page. A filter never narrows itself.
- The dataset that lists B is the one used today. Where it lacks A, or the
  path, B's list holds every value.

It is worked out from the relationships the dataset read already returns. One
optional key in `shell.yml` switches it off for a list: `narrowed: false` on a
dimension filter. No setting turns a join on.

## A chosen value that no longer fits

It is kept, never dropped. In its list it stays chosen, comes first and is
marked "no match". The reader unticks it.

Nothing rewrites the address, so shared links, saved views, `default:` values,
`needed:` filters and a filter carried from another page read exactly the
numbers they name. An entity page's own entity narrows nothing. A `needed:`
filter's list narrows like any other.

The chip is not marked. That would take a list query on every page load. A
list cut at 1,000 values marks nothing, since a missing value proves nothing.

## Cost

The page's own read is unchanged. A list is read only while its menu is open,
as today, with the chosen values as filters in that one query. The answer is
kept for five minutes by field, dataset and narrowing values.

## Access

The narrowed list is the same governed query as today's list, with filters a
reader could send through `/api/v1/query`: row rules join it, masks apply and
it is audited. The API refuses a filter on a field masked for the reader, so a
masked field cannot narrow a list. The web app then reads the full list and
shows no narrowing line. A field the reader may not see has no join in the
dataset read, so it narrows nothing.

A security test proves it on real anfra and Cerbos: the narrowing query on a
masked field is refused and returns no value. A web security test proves the
fallback.

## Agents

No command or tool lists a filter's values. `get_page` and `mb page list` name
the dimension, and the agent queries it with the filters it wants. So nothing
changes there. The `shell.yml` schema, `mb check` and the project's `AGENTS.md`
block gain `narrowed`.

## Look

One quiet line at the top of a narrowed list: "Narrowed by Category" and "Show
all". "Show all" holds until the menu closes. An empty narrowed list says "No
value matches" above it. Nothing else changes.

## Tests

The rule: same model, parent model, child model, through a fact, two-way join,
inactive join, `narrowed: false`. The menu: the line, "Show all", a kept value,
a cut list, and a link that opens with its own values. One query on real anfra:
a list filtered on a parent model holds only that parent's children.
