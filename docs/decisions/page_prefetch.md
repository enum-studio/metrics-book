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
loads the page and is counted as any other.

## What the mark does

The browser names each read with a new UUID in `X-Page-Prefetch`. The api
honours it on `GET /api/v1/pages/{path}` and `POST /api/v1/pages/{path}/read`
for a person's own browser session, and ignores it from anyone else. It also
ignores it on a plan and on a read of some blocks.

| | A page's own read | A read ahead |
|---|---|---|
| Sign-in, Cerbos, row rules, masking, proofs | yes | the same |
| Audit rows | every decision and result | the same rows, with `prefetch_id` set |
| `browser_read` tokens | up to 240 a minute | only while fewer than 120 are taken |
| Query lane | interactive | background, behind every reader who waits |
| Over the limit | 429 | 204 with no body, nothing planned or run |
| Counts as use | yes | once the person opens the page |

The 204 is for a read nobody asked for: an error would be logged and shown
for something the person never did. The page then reads for itself.

A waiting query moves up one lane every two seconds, as any does, so a click
on a busy server can wait behind other readers for a moment longer than a
fresh read would.

## Usage counts the pages people open

`prefetch_id` is made by the api from the browser's UUID, the person, the
page and the filters. The browser never sees it. When the page opens, the
browser sends `POST /api/v1/pages/{path}/opened` with the UUIDs of what the
page took. The api makes the ids again, so another person, page or filter
makes an id that matches nothing. It records one `open_prefetch` row when the
prefetch was allowed and is under a minute old. A unique index on
`prefetch_id` allows one such row. Anything else answers `opened: false` and
changes nothing.

`usage_rollup()` leaves marked rows out until it has an `open_prefetch` row
for the same person, and then counts each once, whichever came first.

Nothing waits for the call. If it is lost, the visit is uncounted. We chose
that over counting a hover, because a page nobody opened must not look used.

The same migration, `0133_page_prefetch`, stops one visit from counting
twice. A browser loads a page's definition and then reads its data, and the
read plans from the definition, so both wrote a counted `page` view. The
read's view now carries the status `planned`, and the rollup skips those from
a browser. A filter change reads the data again, so it no longer adds a page
view. Metric and dataset reads still count every time. An API key, the CLI
and MCP read without loading the definition first, so theirs count as before.
**Page views from the web are lower from this release on. Earlier counts stay
as they were, so a comparison across it shows a drop nobody caused.**

Query latency on the Ops screens and in budgets includes reads ahead, since
the warehouse ran them.

## Checked by

`apps/web/src/pages/hover-prefetch.test.ts`, "a read ahead of a click" in
`apps/api/src/rest/page-read_security_test.ts`, and the rollup's cases in
`apps/api/src/db/saved-usage-questions_security_test.ts`.
