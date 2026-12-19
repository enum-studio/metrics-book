# Trend window, 7 December 2026

Status: approved by Martin on 7 December 2026 ("let's go option 3", and "a
monthly graph should do YoY comparison if it does comparison").

## The problem

A trend reads the page's period. Under the default `month_to_date`, a trend
with `grain: month` has one point, and a line with one point draws nothing:
the block shows empty axes until the reader picks a longer period. The
sales pages of a first project hit this on every monthly trend. Picking a longer
default period fixes the trends but moves the page's tiles to that period
too, and drawing the trend by day turns a 12-month view into noise.

A month trend also compares against the page's comparison range. Under
`prior_period` and month to date that is the first days of last month: one
month point against another. A monthly line reads against the same months a
year earlier.

## Decisions

### D1. A trend may set its own window

A `trend` block takes `window`, an integer from 2 to 60: how many steps of its
grain it draws. A trend with `window` must set `grain` too
(`dependentRequired` in `page.schema.json`, so `mb check` refuses it);
the automatic grain stays for trends without a window.

```yaml
- trend:
    grain: month
    window: 13
    metrics: [number_of_memberships_sold]
```

### D2. The window ends where the page period ends

The window's last step is the grain step that holds the end of the page's
period. Its first day is the first day of the step `window - 1` steps
before that. Over a running period the window ends on the period's last day,
so its last step may be partial, as the period itself is. Over a period that
is over it ends on the last whole step, and counts back from there. Weeks start
on the brand's `week_starts`, as everywhere else. The page's dimension filters and
entity parameter still apply. The page period decides where the window
ends, never how long it is.

Example, today 5 December 2026, period `month_to_date`, `grain: month`,
`window: 13`: the trend reads 1 December 2025 to 5 December 2026, 13 points.

### D3. A month trend compares with last year

When the block compares (`compare` is not `false`) and the page has a
comparison (`compare` is not `none`):

- **Month grain**, with or without a window: the comparison is the trend's
  own range a year earlier, whatever the page's comparison is. In the
  example: 1 December 2024 to 5 December 2025.
- **Day or week grain with a window**: `prior_year` is the window a year
  earlier; `prior_period` is the window moved back by its own length.
- **Day or week grain without a window**: unchanged, the page's comparison
  range.

A day-grain window compared with last year moves both ends back twelve
months, so across 29 February the comparison can be a day longer or shorter.

**Points pair by their step, never by their place.** A query answers only the
steps that hold rows, so a metric whose history is shorter than the
comparison, or a week without rows, leaves the two answers with different
counts. `pairSteps` in `packages/charts/src/page-filters.ts` gives each of the
trend's steps its own comparison:

- a comparison a year earlier: the same day, month, quarter or year a year
  earlier, or the week 52 weeks earlier, as `trendRanges` moves a week. The
  week 52 weeks earlier has another ISO week number after a 53-week year.
  29 February has no day a year earlier;
- the previous period: the step as far into the comparison range as the point
  is into the trend's own. A shorter period before leaves the last steps
  without one.

A step without a comparison reads as no value, never 0 and never another
step's. A step without rows between the trend's first and last is a gap in the
line and a row without a value. A tile's weekly sparkline pairs the same way.
The chart, its table, the tile and a drawing script all read these paired
points. The Markdown export lists each period's rows with their own dates, as
the queries answer them.

The comparison line and its table column are named for what they show:
"Last year" when the comparison is a year earlier, else "Previous period".

### D4. One function decides a trend's ranges

`trendRanges` in `packages/charts/src/page-filters.ts` takes the block's
inputs, the page's period range, comparison and compare kind, and the week
start, and returns the trend's grain, range and comparison range. Every
place that reads a trend uses it, so the planned read, the browser and the
exports cannot disagree:

- the page read planner (`apps/api/src/services/page-asks.ts`), and so
  `mb pages plan`;
- the Markdown export (`apps/api/src/services/page-markdown.ts`), and so
  MCP `get_page`;
- the PDF and PowerPoint export scope (`apps/api/src/services/page-exports.ts`):
  those formats are rendered by a browser drawing the trend block, so the
  export pins each trend's range and comparison for the datasets of that
  trend's metrics only, and one notes scope per metric and notes range
  (`noteDays`: the trend's days and any of the period that whole steps leave
  out);
- the trend block (`apps/web/src/pages/blocks/trend.tsx`): its series, its
  annotations and its series scope;
- a drawn trend's script data (`apps/web/src/pages/blocks/custom/data.ts`).

A test proves the planner and the browser ask the same AQL for a windowed
month trend, as the planner's existing parity tests do for other blocks.

### D5. Existing pages

A trend without `window` reads exactly as before, except that a month trend's
comparison line now shows last year (D3). This changes what existing month
trends compare against. It moves no metric number. The Markdown export's
second table under a trend was headed `(Comparison)`; it is now headed
`(Previous period)` or `(Last year)`, as the line is named.

## Acceptance

- The D2 example gives 13 points and the D3 comparison range, in the
  browser, the page read and the Markdown export.
- `grain: week`, `window: 8`, `week_starts: monday`, today Saturday
  5 December 2026: the range starts Monday 12 October 2026.
- `grain: day`, `window: 30`: the range is the 30 days ending on the
  period's end.
- `window` without `grain`, `window: 1` and `window: 61` fail `mb check`.
- `mb blocks list --json` shows `window` with an example.
