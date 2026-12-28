# The Metrics Book and the Guides section

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you write or change a guide, the book or the Guides section.

### The Metrics Book

The Metrics Book teaches the business in guides. Mark one `shell.yml` group
with `book: true`: its pages, in order, are the guides, and the first is the
start guide. Before answering a business question for the first time in a
session, read the start guide with `get_page("book")`, then the guide it points to.
In a guide's `prose`, link a question to the page that answers it:
`[Which products sell?](/pages/products/overview)`, in exactly that spelling
(`pages.link_spelling`). The page must exist and open without a key
(`pages.unknown_page`). A reader who may not open it gets the words alone.
Guides are pages with `kind: guide`. Besides `prose`, `areas`, `metric_card`
and `naming`, two blocks take `{metric, width?, draw?, exports?}` like
`equation`: `bridge` for a metric with sum edges in `semantic/metric_tree.yml`
and `drivers` for a metric with a product edge. `mb check` refuses another
metric with `pages.bridge_needs_sum` or `pages.drivers_needs_product`, and a
second `book: true` group with `pages.book_group_repeated`. The page paths
`book` and `book/areas/<area>` are the book's own, so a project page there is
refused with `pages.reserved_path`.

Reading time is computed into the page catalog as `reading_minutes` and never
written: prose at 200 words a minute, equation 20 s, bridge and drivers 40 s,
areas, metric_card and naming 60 s, and 10 s for each `metrics` card shown.
`mb check` refuses a book whose guides total over 11 minutes
(`pages.book_too_long`) and an area page over 4 minutes (`pages.area_too_long`);
each refusal gives the minutes of every guide or area and a suggestion.
`mb book coverage --json` lists the metrics no guide names, by area, most
important first. A critical or high importance metric that lacks
Decision, Watch out or When it moves gets the warning
`semantic.section_missing`. `semantic.section_wording` warns of a section that
opens with what its name already says, such as a Question with "Use it to", and
`semantic.formula_other_dataset` of a Formula that links another dataset's metric
its AQL does not name. None of the three fails `mb check`.

### Guides

The app has a Guides section for the people who sign in. The core ships its
guides to every project, listed from the installed core and never copied into
the project: `help/<slug>` pages in the sections Get started, Metrics Book,
Read the numbers, Plan ahead and Keep track. Change them with one top-level
key in `shell.yml`:

```yaml
guides:
  hide: [budgets]
  pages:
    - guides/asking-for-access
    - { page: guides/our-goals, replaces: goals, reviewed: <digest> }
    - { page: guides/month-end, section: plan }
```

A plain entry is your own guide of `kind: guide`, first in Get started, in the
order written; `section:` (`start`, `book`, `read`, `plan` or `follow`) places
it first in another section. `replaces: <slug>` takes a core guide's place and
its screen's help link. `hide:` drops a core guide. `reviewed:` records the
digest of the core guide you last read. When the core changes it, `mb check`
adds the note `shell.guide_replaced_changed` with the current digest; the note
never fails the check. `mb check` refuses a `guides.pages` entry that is not a
guide (`shell.guide_not_guide`), a slug the core does not ship
(`shell.guide_unknown`), two entries replacing one guide
(`shell.guide_replaced_twice`), a page in both the book group and
`guides.pages` (`shell.guide_listed_twice`), a `section:` that is not one of
the five (`shell.guide_section_unknown`), a page under `help/`
(`pages.reserved_path`) and an app guide over 3 minutes
(`pages.app_guide_too_long`). The core's guides are written for the people who
use the setup, so write yours the same way. Agents read the list with
`get_page("guides")`. `mb upgrade` never rewrites your guides.
