# A page is read ahead of the click

When a person's pointer rests on a link to a page, the browser reads that
page's definition and data, so a click finds them on their way or already
there. Such a read is an ordinary request. Its mark changes who waits and
what counts as use, never what is checked, shown or recorded.

This stops being right when usage must count reads rather than visits, when a
page's data read costs more than the warehouse can give away, or when the
first request of a page no longer needs its definition.

## When the browser reads ahead

`apps/web/src/pages/hover-prefetch.ts` listens for a mouse or a pen on a link
to a page. A touch has no hover, so its press is the click.

- The pointer must rest 120 ms, so links it only crosses cost nothing.
- The tab must be asking for nothing else. The read starts once it is idle.
- One page is read ahead at a time. The next link, or any page's own read,
  stops the one before.
- Leaving the link stops what has not landed, unless the person clicked.
- It is skipped when the browser asks to save data, in a hidden tab, for a
  visitor without a sign-in, in a view as someone else, in a document another
  site opened, and for the page already open.

The read asks for the filters the page will arrive with, so the page's own
request has the same key and a click joins it. A click never starts a second
read. What nobody clicked is forgotten after 45 seconds, and a later click
loads the page as any other.

## What the mark does

The browser names each read with a new UUID in `X-Page-Prefetch`. The api
honours it on `GET /api/v1/pages/{path}` and `POST /api/v1/pages/{path}/read`
for a person's own browser session, and ignores it from anyone else. It also
ignores it on a plan and on a read of some blocks.

| | A page's own read | A read ahead |
|---|---|---|
| Sign-in, Cerbos, row rules, masking, proofs | yes | the same |
| Audit rows | every decision and result | the same rows, with `prefetch_id` set, and `prefetch` as the `reason` of a row that has no other |
| `browser_read` tokens | up to 240 a minute | only while fewer than 120 are taken |
| Query slots | the interactive lane, sharing a running answer | only while no other query waits and half the slots and heap stay free, for as long as that takes; nobody shares it |
| Over the limit | 429 | 204 with no body, nothing planned or run |
| Its data counts as use | yes | once the person opens the page |

The 204 is for a read nobody asked for: an error would be logged and shown
for something the person never did. The page then reads for itself.

A read ahead can still hold up to half the slots when a reader arrives. That
reader starts at once in the other half, and can wait for the rest of a query
already running if it needs more. With a single slot nothing runs ahead.

The limit is on queries. Planning a page, with the SQL anfra compiles for it,
goes at once, as it does for any read. An answer whose SQL is not kept yet can
so put a hover's compile beside a reader's. We accept that: one page is read
ahead at a time, at most 120 a minute, and the compile is kept for the click.

A click lifts all of this: the page says it took the read, and what is still
waiting goes as the page's own read would. The api lifts it before it looks
for the read's row, since a quick click can come before that row is written.
A lost call is sent once more after half a second.

## Usage counts the pages people open

A visit to a page is counted from the visit the app records once it shows the
page (`docs/decisions/saved_usage_questions.md`, "What a page view is"). A
hover records none, so it adds no page view and no reader. The metrics and
datasets the page showed are counted from the rows of its data read, and those
may have been written before the click. So the page says which read it took.

`prefetch_id` is made by the api from the browser's UUID, the person, the
page and the filters. The browser never sees it. When the page takes the read,
the browser sends `POST /api/v1/pages/{path}/opened` with that UUID and the
filters. The api makes the id again, so another person, page or filter makes
an id that matches nothing. It records one `open_prefetch` row when the
prefetch was allowed and is under a minute old. A unique index on
`prefetch_id` allows one such row. Anything else answers `opened: false` and
changes nothing.

`usage_rollup()` leaves marked rows out until it has an `open_prefetch` row
for the same person, and then counts each once, whichever came first.

Nothing waits for the call. If it is lost, the visit still counts and the
figures it showed do not. We chose that over counting a hover, because a
metric nobody looked at must not look used.

Rolling back migration `0135_page_prefetch` drops the mark and keeps the rows.
Its check on `open_prefetch` rows is added `NOT VALID`, so a later upgrade
passes over the openings left without their id.

Query latency on the Ops screens and in budgets includes reads ahead, since
the warehouse ran them.

## Checked by

`apps/web/src/pages/hover-prefetch.test.ts` and, in a real browser,
`hover-prefetch.stack.test.ts`; "a read ahead of a click" in
`apps/api/src/rest/page-read_security_test.ts`, and the rollup's cases in
`apps/api/src/db/saved-usage-questions_security_test.ts`.
