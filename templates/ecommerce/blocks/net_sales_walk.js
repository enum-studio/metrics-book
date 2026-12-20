// template: ecommerce@1
/* global Anfra, document, ResizeObserver */
// Walk from one sales figure to another, a step to a row. The page lists its
// trend's metrics in the order its walk reads them:
//   six metrics, "from gross to net": gross sales, markdowns, promotional
//   discounts, net sales before refunds, refunds, net sales;
//   four metrics, "what moved net sales": net sales, orders, net sales
//   before refunds, refunds. The walk goes from the comparison period's net
//   sales to the period's, through what orders and order value did and what
//   refunds took.
// A step is the period's total of its metric; the comparison period's total
// shows as a tick on the same row, and the number of a step sits at its end.
const { data: entries } = Anfra.block;
const svgNamespace = "http://www.w3.org/2000/svg";
const locale = new Intl.NumberFormat().resolvedOptions().locale;

function node(name, attributes = {}, text) {
  const element = document.createElementNS(svgNamespace, name);
  for (const [key, value] of Object.entries(attributes))
    element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

const figure = document.createElement("figure");
figure.style.cssText =
  "margin:0;height:100vh;display:flex;flex-direction:column";
const plot = node("svg", {
  role: "img",
  "aria-labelledby": "walk-title",
  "aria-describedby": "walk-description",
  width: "100%",
});
plot.style.cssText = "display:block;flex:1 1 0;min-height:0";
const caption = document.createElement("figcaption");
caption.style.cssText =
  "margin:0 var(--mb-space-3) var(--mb-space-2);" +
  "font-size:var(--mb-type-meta);line-height:var(--mb-leading-meta);" +
  "color:var(--mb-ink-secondary)";
figure.append(plot, caption);
document.body.append(figure);

const sum = (points) =>
  (points ?? []).reduce(
    (total, { value }) => total + (Number.isFinite(value) ? value : 0),
    0,
  );
const has = (points) =>
  (points ?? []).some(({ value }) => Number.isFinite(value));

function formatter(format, compact = false) {
  const marker = format?.match(/\[\$([^\]]*)\]/u)?.[1];
  const code =
    { "€": "EUR", $: "USD", "£": "GBP", "¥": "JPY" }[marker] ?? marker;
  const currency = code && /^[A-Z]{3}$/u.test(code) ? code : undefined;
  return new Intl.NumberFormat(locale, {
    style: currency ? "currency" : "decimal",
    ...(currency ? { currency } : {}),
    ...(compact
      ? { notation: "compact", maximumSignificantDigits: 3 }
      : { maximumFractionDigits: 0 }),
  });
}

// Each row: its name, whether it is a total or a step, where the step starts
// and ends on the running scale, and the same for the comparison period.
function grossToNet() {
  const [gross, markdowns, promotions, before, refunds, net] = entries.map(
    (entry) => ({ now: sum(entry.current), then: sum(entry.previous) }),
  );
  const row = (name, kind, from, to, then) => ({ name, kind, from, to, then });
  return {
    compared: entries.some((entry) => has(entry.previous)),
    rows: [
      row("Gross sales", "total", 0, gross.now, gross.then),
      row(
        "Markdowns",
        "less",
        gross.now,
        gross.now - markdowns.now,
        markdowns.then,
      ),
      row(
        "Discount codes and deals",
        "less",
        gross.now - markdowns.now,
        gross.now - markdowns.now - promotions.now,
        promotions.then,
      ),
      row("Net sales before refunds", "total", 0, before.now, before.then),
      row(
        "Refunds",
        "less",
        before.now,
        before.now - refunds.now,
        refunds.then,
      ),
      row("Net sales", "total", 0, net.now, net.then),
    ],
  };
}

function whatMoved() {
  const [net, orders, before, refunds] = entries.map((entry) => ({
    now: sum(entry.current),
    then: sum(entry.previous),
    seen: has(entry.previous),
  }));
  const compared = net.seen && orders.seen && before.seen && refunds.seen;
  // Orders move sales at last period's value of an order; the rest of the
  // move in sales before refunds is what each order was worth.
  const perOrder = orders.then === 0 ? 0 : before.then / orders.then;
  const fromOrders = (orders.now - orders.then) * perOrder;
  const fromValue = before.now - before.then - fromOrders;
  const start = net.then;
  const row = (name, kind, from, to) => ({ name, kind, from, to });
  return {
    compared,
    rows: [
      row("Net sales, comparison period", "total", 0, start),
      row("More or fewer orders", "move", start, start + fromOrders),
      row(
        "Order value",
        "move",
        start + fromOrders,
        start + fromOrders + fromValue,
      ),
      row("Refunds", "move", start + fromOrders + fromValue, net.now),
      row("Net sales, this period", "total", 0, net.now),
    ],
  };
}

function draw() {
  const walk = entries.length === 4 ? whatMoved() : grossToNet();
  const title = node(
    "title",
    { id: "walk-title" },
    "From one sales figure to another",
  );
  const description = node("desc", { id: "walk-description" });
  plot.replaceChildren(title, description);
  const width = Math.max(240, plot.clientWidth);
  const height = Math.max(120, plot.clientHeight);
  plot.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const numbers = formatter(entries[0]?.format);
  const compact = formatter(entries[0]?.format, true);

  if (!walk.compared && entries.length === 4) {
    const empty = "Choose a comparison period to see what moved.";
    caption.textContent = empty;
    description.textContent = empty;
    plot.append(
      node(
        "text",
        {
          x: width / 2,
          y: height / 2,
          "text-anchor": "middle",
          class: "mb-chart-label",
        },
        empty,
      ),
    );
    return;
  }

  const { rows } = walk;
  // What moved sales is drawn as gains and losses either side of zero, the
  // two totals as figures: against a whole year's sales a month's move is a sliver.
  const moved = entries.length === 4;
  const ends = moved
    ? rows
        .filter((each) => each.kind === "move")
        .flatMap((each) => [0, each.to - each.from])
    : rows.flatMap((each) => [each.from, each.to, each.then ?? 0]);
  const low = Math.min(0, ...ends);
  const high = Math.max(...ends, 1);
  const left = 16;
  const right = width - 16 - 64;
  const x = (value) => left + ((value - low) / (high - low)) * (right - left);
  const rowHeight = Math.max(30, Math.min(52, (height - 12) / rows.length));
  const barHeight = Math.min(18, rowHeight - 18);

  rows.forEach((each, index) => {
    const top = 6 + index * rowHeight;
    const total = each.kind === "total";
    const start =
      moved && !total
        ? Math.min(0, each.to - each.from)
        : Math.min(each.from, each.to);
    const stop =
      moved && !total
        ? Math.max(0, each.to - each.from)
        : Math.max(each.from, each.to);
    const fill = total
      ? "var(--mb-current)"
      : each.kind === "move"
        ? each.to >= each.from
          ? "var(--mb-better)"
          : "var(--mb-worse)"
        : "color-mix(in oklab, var(--mb-current) 35%, var(--mb-surface))";
    const group = node("g");
    const signed = each.to - each.from;
    const detail = total
      ? numbers.format(each.to)
      : `${signed < 0 ? "−" : "+"}${numbers.format(Math.abs(signed))}`;
    // The comparison period's total of the same row, as a change on hover.
    const against =
      each.then == null || each.then === 0 || !walk.compared
        ? ""
        : `; ${((((total ? each.to : Math.abs(signed)) - each.then) / Math.abs(each.then)) * 100).toFixed(1)}% against the comparison period`;
    group.append(
      node("title", {}, `${each.name}: ${detail}${against}`),
      node(
        "text",
        { x: left, y: top + 12, class: "mb-chart-label" },
        each.name,
      ),
      moved && total
        ? node(
            "text",
            {
              x: left,
              y: top + 16 + barHeight / 2,
              dy: ".35em",
              class: "mb-chart-headline",
            },
            numbers.format(each.to),
          )
        : node("rect", {
            x: x(start),
            y: top + 16,
            width: Math.max(2, x(stop) - x(start)),
            height: barHeight,
            rx: 3,
            fill,
          }),
    );
    if (!(moved && total))
      group.append(
        node(
          "text",
          {
            x: Math.min(width - 4, x(stop) + 6),
            y: top + 16 + barHeight / 2,
            dy: ".35em",
            "text-anchor": x(stop) + 6 + 64 > width ? "end" : "start",
            class: "mb-chart-value",
          },
          total
            ? compact.format(each.to)
            : `${signed < 0 ? "−" : "+"}${compact.format(Math.abs(signed))}`,
        ),
      );
    plot.append(group);
  });

  const last = rows.at(-1);
  const summary =
    entries.length === 4
      ? `Net sales went from ${numbers.format(rows[0].to)} to ${numbers.format(last.to)}.`
      : `Of ${numbers.format(rows[0].to)} in gross sales, ${numbers.format(last.to)} stayed as net sales.`;
  caption.textContent = summary;
  description.textContent = `Rows from one sales figure to the next. ${summary}`;
}

new ResizeObserver(draw).observe(plot);
draw();
