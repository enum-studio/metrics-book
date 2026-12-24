// template: ecommerce@1
/* global Anfra, document */
// Walk from one sales figure to another, a step to a row: its name, its bar
// and its number on one line. The page draws `kpi_tiles` with it, so each
// figure is the tile's own: the metric over the page's whole period and over
// the comparison the reader chose. The metrics stand in the order the walk
// reads them:
//   six metrics, "from gross to net": gross sales, markdowns, promotional
//   discounts, net sales before refunds, refunds, net sales;
//   four metrics, "what moved net sales": net sales, orders, net sales
//   before refunds, refunds. The walk goes from the comparison period's net
//   sales to the period's, through what orders and order value did and what
//   refunds took.
// Hovering a row gives the full number, and on the gross to net walk its
// change on the comparison period.
const { data: entries, filters } = Anfra.block;
const locale = new Intl.NumberFormat().resolvedOptions().locale;

// Totals in the series colour, what is taken off them in a lighter tint of it.
// Only a step that helped or hurt takes the better or worse colour, eased
// towards the surface so it sits calmly beside the rest in light and dark.
const style = document.createElement("style");
style.textContent = `
  .walk { box-sizing: border-box; min-height: 100vh; margin: 0; padding: var(--mb-space-2) var(--mb-space-4); display: grid; grid-template-columns: max-content minmax(0, 1fr); grid-auto-rows: 1fr; column-gap: var(--mb-space-5); font: 400 var(--mb-type-ui)/var(--mb-leading-ui) var(--mb-font-text); color: var(--mb-ink) }
  .step { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center }
  .step > :first-child { color: var(--mb-ink-secondary) }
  .step[data-kind="total"] > :first-child { color: var(--mb-ink); font-weight: 600 }
  .track { position: relative; height: 24px; margin-inline-end: calc(var(--digits) * 1ch + var(--mb-space-3)) }
  .bar { position: absolute; inset-block: 0; min-width: 2px; border-radius: 3px; background: var(--fill) }
  .bar[data-cut] { border-start-start-radius: 0; border-end-start-radius: 0; background: linear-gradient(to right, transparent, var(--fill) var(--mb-space-8)) }
  .value { position: absolute; inset-block: 0; display: flex; align-items: center; padding-inline-start: var(--mb-space-2); white-space: nowrap; font-family: var(--mb-font-numbers); font-variant-numeric: tabular-nums; font-weight: 600 }
  .walk [data-fill="total"] { --fill: var(--mb-current) }
  .walk [data-fill="less"] { --fill: color-mix(in oklab, var(--mb-current) 46%, var(--mb-surface)) }
  .walk [data-fill="better"] { --fill: color-mix(in oklab, var(--mb-better) 65%, var(--mb-surface)) }
  .walk [data-fill="worse"] { --fill: color-mix(in oklab, var(--mb-worse) 65%, var(--mb-surface)) }
  .none { min-height: 100vh; margin: 0; display: grid; place-items: center; font: 400 var(--mb-type-ui)/var(--mb-leading-ui) var(--mb-font-text); color: var(--mb-ink-secondary) }
  @media (max-width: 520px) {
    .walk { grid-template-columns: minmax(0, 1fr); padding-inline: var(--mb-space-3) }
    .step { align-content: center; row-gap: 2px; grid-template-rows: auto 18px }
    .track { height: 18px }
  }
`;
document.head.append(style);

function element(name, attributes = {}, ...children) {
  const made = document.createElement(name);
  for (const [key, value] of Object.entries(attributes))
    if (value !== undefined) made.setAttribute(key, String(value));
  made.append(...children);
  return made;
}

// `whole` is the value over complete days, sent where the shown one holds an
// unfinished day too: that is what the comparison period is set against.
const totals = entries.map(({ value, comparison, whole = value }) => ({
  now: Number.isFinite(value) ? value : 0,
  done: Number.isFinite(whole) ? whole : 0,
  then: Number.isFinite(comparison) ? comparison : null,
}));

function formatter(format) {
  const marker = format?.match(/\[\$([^\]]*)\]/u)?.[1];
  const code =
    { "€": "EUR", $: "USD", "£": "GBP", "¥": "JPY" }[marker] ?? marker;
  const currency = code && /^[A-Z]{3}$/u.test(code) ? code : undefined;
  return new Intl.NumberFormat(locale, {
    style: currency ? "currency" : "decimal",
    ...(currency ? { currency } : {}),
    maximumFractionDigits: 0,
  });
}

// Each row: its name, whether it is a total or a step, where the step starts
// and ends on the running scale, and the comparison period's total of it.
function grossToNet() {
  const [gross, markdowns, promotions, before, refunds, net] = totals;
  const row = (index, kind, from, to) => ({
    name: entries[index].label,
    kind,
    from,
    to,
    then: totals[index].then,
    done: totals[index].done,
  });
  const marked = gross.now - markdowns.now;
  return [
    row(0, "total", 0, gross.now),
    row(1, "less", gross.now, marked),
    row(2, "less", marked, marked - promotions.now),
    row(3, "total", 0, before.now),
    row(4, "less", before.now, before.now - refunds.now),
    row(5, "total", 0, net.now),
  ];
}

const dayText = (day) =>
  new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));

function whatMoved() {
  const [net, orders, before] = totals;
  if (totals.some(({ then }) => then === null)) return null;
  // Both ends are over complete days, so an unfinished one moves nothing.
  // Orders move sales at last period's value of an order; the rest of the
  // move in sales before refunds is what each order was worth.
  const perOrder = orders.then === 0 ? 0 : before.then / orders.then;
  const fromOrders = (orders.done - orders.then) * perOrder;
  const byOrders = net.then + fromOrders;
  const byValue = net.then + before.done - before.then;
  const row = (name, kind, from, to) => ({ name, kind, from, to });
  return [
    // The names the page's filters use for the two periods.
    row(
      filters?.compare === "prior_year" ? "Last year" : "Previous period",
      "total",
      0,
      net.then,
    ),
    row("Orders", "move", net.then, byOrders),
    row("Average order value", "move", byOrders, byValue),
    row("Refunds", "move", byValue, net.done),
    row(
      `${filters?.period === "year_to_date" ? "This year" : "This period"}${filters?.whole ? ` to ${dayText(filters.whole.end)}` : ""}`,
      "total",
      0,
      net.done,
    ),
  ];
}

const moved = entries.length === 4;
const rows = moved ? whatMoved() : grossToNet();
if (rows === null) {
  document.body.append(
    element(
      "p",
      { class: "none" },
      // Today, and a period on its first day, have no complete day to compare.
      filters?.soFar && filters.compare !== "none"
        ? "No complete day to compare yet."
        : "Choose a comparison period to see what moved.",
    ),
  );
} else {
  const numbers = formatter(entries[0]?.format);
  const ends = rows.flatMap(({ kind, from, to }) =>
    kind === "total" ? [to] : [from, to],
  );
  const high = Math.max(...ends, 0);
  let low = Math.min(...ends, 0);
  // A month's move is a sliver of a year's sales. What moved is drawn from
  // just under the lowest step, and a total's bar fades out where it is cut.
  if (moved && Math.min(...ends) > 0) {
    const lowest = Math.min(...ends);
    low = Math.max(0, lowest - (high - lowest) * 0.5);
    if (low < lowest / 3) low = 0;
  }
  const at = (value) => ((value - low) / (high - low || 1)) * 100;

  const figure = ({ kind, from, to }) =>
    kind === "total"
      ? numbers.format(to)
      : `${to < from ? "−" : "+"}${numbers.format(Math.abs(to - from))}`;
  // The numbers stand after their bars: room for the longest is kept free.
  const digits = Math.max(...rows.map((each) => figure(each).length));
  const walk = element("div", {
    class: "walk",
    style: `--digits:${digits}`,
    role: "table",
    "aria-label": moved ? "What moved net sales" : "From gross to net sales",
  });
  for (const each of rows) {
    const { name, kind, from, to, then, done } = each;
    const total = kind === "total";
    const change = to - from;
    const number = figure(each);
    // The comparison period's total of the same row, as a change on hover.
    const against = then
      ? `, ${(((done - then) / Math.abs(then)) * 100).toFixed(1)}% against the comparison period`
      : "";
    const start = at(
      total ? Math.max(low, Math.min(0, to)) : Math.min(from, to),
    );
    const stop = at(total ? Math.max(low, to) : Math.max(from, to));
    const fill = kind === "move" ? (change < 0 ? "worse" : "better") : kind;
    walk.append(
      element(
        "div",
        {
          class: "step",
          role: "row",
          "data-kind": kind,
          title: `${name}: ${number}${against}`,
        },
        element("span", { role: "rowheader" }, name),
        element(
          "div",
          { class: "track", role: "cell" },
          element("span", {
            class: "bar",
            "data-fill": fill,
            "data-cut": total && low > 0 ? "" : undefined,
            style: `left:${start}%;width:${stop - start}%`,
          }),
          element("span", { class: "value", style: `left:${stop}%` }, number),
        ),
      ),
    );
  }
  document.body.append(walk);
}
