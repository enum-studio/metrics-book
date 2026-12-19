# Filters narrow each other's lists

18 December 2026.

After a reader chooses a category, the subcategory filter lists only that
category's subcategories. Only the lists and a note on a chip change. The
page's query, its address and its numbers stay as they are.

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

A dimension the dataset defines itself, on no model, neither narrows nor is
narrowed.

It is worked out from the relationships the dataset read already returns. Two
optional keys in `shell.yml`, both on a dimension filter, take a narrowing away.
`narrowed: false` switches it off for that filter's list. No setting turns a
join on.

### One filter under another

On one model, category and subcategory narrow each other, so choosing a
subcategory would leave the category list with one value. `under: category` on
the subcategory filter says which is the parent: a filter never narrows the one
it is under, nor anything above that. The automatic rule holds for all other
pairs. The chain is read from every filter of the shell, listed on the page or
not. `mb check` refuses a name that is no dimension filter, a loop, and a parent
that cannot narrow the filter under it.

## A chosen value that no longer fits

It is kept, never dropped. In its list it stays chosen, comes first and is
marked "no match". The reader unticks it.

Nothing rewrites the address, so shared links, saved views, `default:` values,
`needed:` filters and a filter carried from another page read exactly the
numbers they name. An entity page's own entity narrows nothing. A `needed:`
filter's list narrows like any other.

While a search is typed in a needed filter's list, a value that no longer fits
comes last, so Enter does not take it.

When a reader changes a filter that narrows another chosen one, that one list
is read, after the page's own read. A value it no longer holds is marked "no
match" on its chip, with "Remove", which takes away only those values. Among
filters that narrow each other, only the older choice is marked. A needed
filter keeps at least one value. On a phone, a chip with one value has no
"Remove": its cross does the same.

A page load, a link, a saved view, Reset, Back and Forward read nothing and
mark no chip, and each drops what the reader had changed before it: a list
query on every page load is the alternative. A list cut at 1,000
values, masked for the reader, or holding a value no filter can, marks nothing,
since a missing value proves nothing. A true or false value and a number are
compared as the text the filter holds.

A narrowed list that fails to load still says what narrows it and offers "Show
all", so a reader is never left without the values.

## Cost

The page's own read is unchanged. A list is read while its menu is open, as
today, with the chosen values as filters in that one query, and after a
reader's change for each chosen filter it narrows. The answer is kept for five
minutes by field, dataset and narrowing values, so the two share it.

## Access

The narrowed list is the same governed query as today's list, with filters a
reader could send through `/api/v1/query`: row rules join it, masks apply and
it is audited. The API refuses a filter on a field masked for the reader, so a
masked field cannot narrow a list. After that refusal, or a plain `forbidden`,
the web app reads the full list, shows no narrowing line and marks nothing. A field the reader may not see has no join in the
dataset read, so it narrows nothing.

A security test proves it on real anfra and Cerbos: the narrowing query on a
masked field is refused and returns no value. A web security test proves the
fallback.

## Agents

No command or tool lists a filter's values. `get_page` and `mb page list` name
the dimension, and the agent queries it with the filters it wants. So nothing
changes there. The `shell.yml` schema, `mb check` and the project's `AGENTS.md`
block gain `narrowed` and `under`.

## Look

One quiet line at the top of a narrowed list: "Narrowed by Category" and "Show
all". "Show all" holds until the menu closes, is reached by keyboard and moves
focus to the search field. The line, the change to all values and a chip's "no
match" are status messages a screen reader reads out. An empty narrowed list
says "No value matches" under the line. Nothing else changes.

## Tests

The rule: same model, parent model, child model, through a fact, two-way join,
inactive join, `narrowed: false`, `under`. The menu: the line, "Show all", a kept value,
and two filters narrowing each other on one model. The chip: marked after a
reader's change, not on a page load or a link, not from a cut or masked list.
One query on real anfra: a list filtered on a parent model holds only that
parent's children.
