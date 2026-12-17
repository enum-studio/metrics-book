// template: ecommerce@1
/* global Anfra, document, Option, ResizeObserver */
// Draw the trend the page supplies. The host still owns its reads and filters.
const { data: entries, filters, inputs } = Anfra.block;
const grain = inputs.grain ?? "day";
const svgNamespace = "http://www.w3.org/2000/svg";
const comparisonLabel = "Comparison period";
const accent = "var(--anfra-color-accent)";
const muted = "var(--anfra-color-muted)";
const border = "var(--anfra-color-border)";
const day = 86_400_000;
const locale = new Intl.NumberFormat().resolvedOptions().locale;
const shortDate = new Intl.DateTimeFormat(locale, {
  timeZone: "UTC",
  month: "short",
  ...(grain === "month" ? { year: "2-digit" } : { day: "numeric" }),
});
const fullDate = new Intl.DateTimeFormat(locale, {
  timeZone: "UTC",
  month: "long",
  year: "numeric",
  ...(grain === "month" ? {} : { day: "numeric" }),
});

function node(name, attributes = {}, text) {
  const element = document.createElementNS(svgNamespace, name);
  for (const [key, value] of Object.entries(attributes))
    element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

const figure = document.createElement("figure");
// The frame's height is the block's: the chart takes what the picker and
// the caption leave.
figure.style.cssText =
  "margin:0;height:100vh;display:flex;flex-direction:column";
const picker = document.createElement("select");
picker.setAttribute("aria-label", "Metric");
picker.style.cssText =
  "margin:var(--mb-space-2) var(--mb-space-3) 0;max-width:calc(100% - 2 * var(--mb-space-3))";
entries.forEach(({ label }, index) => picker.add(new Option(label, index)));
if (entries.length > 1) figure.append(picker);
const plot = node("svg", {
  role: "img",
  "aria-labelledby": "trend-title",
  "aria-describedby": "trend-description",
  width: "100%",
});
plot.style.cssText = "display:block;flex:1 1 0;min-height:0";
// The chart's summary in words, visible under it; the <desc> repeats it for
// assistive technology.
const caption = document.createElement("figcaption");
caption.style.cssText =
  "margin:0 var(--mb-space-3) var(--mb-space-2);" +
  "font-size:var(--mb-type-meta);line-height:var(--mb-leading-meta);" +
  "color:var(--mb-ink-secondary)";
figure.append(plot, caption);
document.body.append(figure);

const monthOf = (date) => date.getUTCFullYear() * 12 + date.getUTCMonth();
function offset(date, start) {
  if (grain === "month") return monthOf(date) - monthOf(start);
  return Math.round((date - start) / (grain === "week" ? 7 * day : day));
}

function dated(points, range) {
  const start = new Date(range?.start ?? points[0]?.date);
  return points.map(({ date, value }) => {
    const when = new Date(date);
    return { date: when, offset: offset(when, start), value };
  });
}

const measured = (point) => Number.isFinite(point.value);

function formatter(format, compact = false) {
  const marker = format?.match(/\[\$([^\]]*)\]/u)?.[1];
  const code =
    { "€": "EUR", $: "USD", "£": "GBP", "¥": "JPY" }[marker] ?? marker;
  const currency = code && /^[A-Z]{3}$/u.test(code) ? code : undefined;
  const style =
    marker === "" || currency
      ? "currency"
      : format?.includes("%")
        ? "percent"
        : "decimal";
  return new Intl.NumberFormat(locale, {
    style,
    ...(currency ? { currency } : {}),
    ...(compact
      ? { notation: "compact", maximumSignificantDigits: 3 }
      : { maximumFractionDigits: 2 }),
  });
}

function axis(values) {
  const smallest = Math.min(...values);
  const largest = Math.max(...values);
  const padding = smallest === largest ? Math.abs(largest) * 0.1 || 1 : 0;
  const ideal = (largest - smallest + 2 * padding) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const unit = [1, 2, 5].find((each) => each * magnitude >= ideal) ?? 10;
  const step = unit * magnitude;
  const floor = Math.floor((smallest - padding) / step);
  const ceiling = Math.ceil((largest + padding) / step);
  return Array.from(
    { length: ceiling - floor + 1 },
    (_, i) => (floor + i) * step,
  );
}

function line(points, name, scales, numbers, dashed = false) {
  const { x, y } = scales;
  const color = dashed ? muted : accent;
  const group = node("g", { fill: color });
  const runs = [];
  let previous;
  for (const point of points) {
    if (!measured(point)) {
      previous = undefined;
      continue;
    }
    const cx = x(point.offset);
    const cy = y(point.value);
    runs.push(previous === point.offset - 1 ? `H${cx} V${cy}` : `M${cx} ${cy}`);
    previous = point.offset;
    const dot = node("circle", {
      cx,
      cy,
      r: 3,
      stroke: "var(--anfra-color-bg)",
    });
    dot.append(
      node(
        "title",
        {},
        `${name}, ${fullDate.format(point.date)}: ${numbers.format(point.value)}`,
      ),
    );
    group.append(dot);
  }
  group.prepend(
    node("path", {
      d: runs.join(" "),
      fill: "none",
      stroke: color,
      "stroke-width": 2,
      ...(dashed ? { "stroke-dasharray": "5 4" } : {}),
    }),
  );
  return group;
}

// The plot's size, read after the caption is set: the caption's lines take
// their share of the frame first, so the drawing never scales to fit.
function measure() {
  const width = Math.max(240, plot.clientWidth);
  const height = Math.max(120, plot.clientHeight);
  plot.setAttribute("viewBox", `0 0 ${width} ${height}`);
  return { width, height };
}

function draw() {
  const entry = entries[Number(picker.value || "0")];
  const title = node(
    "title",
    { id: "trend-title" },
    entry?.label ?? "Metric trend",
  );
  const description = node("desc", { id: "trend-description" });
  plot.replaceChildren(title, description);

  const current = dated(entry?.current ?? [], filters.range);
  const previous = dated(entry?.previous ?? [], filters.comparison);
  const comparison = previous.some(measured);
  const observations = [...current, ...previous].filter(measured);
  if (observations.length === 0) {
    const empty = "No values in this period.";
    description.textContent = empty;
    caption.textContent = empty;
    const { width, height } = measure();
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

  const numbers = formatter(entry?.format);
  const axisNumbers = formatter(entry?.format, true);
  const latest = current.findLast(measured);
  // The caption is the one-line summary; the <desc> also says how it is drawn.
  const summary = latest
    ? `The latest value was ${numbers.format(latest.value)} ${grain === "month" ? "in" : "on"} ${fullDate.format(latest.date)}.`
    : "There is no value in the selected period.";
  caption.textContent = summary;
  description.textContent = [
    "Step chart for the selected period.",
    comparison ? "A dashed line shows the comparison period." : "",
    summary,
  ]
    .filter(Boolean)
    .join(" ");
  const { width, height } = measure();

  const ticks = axis(observations.map(({ value }) => value));
  const left = 62;
  const right = width - 16;
  const top = 24;
  const stacked = comparison && width < 340;
  const legendHeight = stacked ? 43 : 25;
  const bottom = height - 39 - (comparison ? legendHeight : 0);
  const offsets = [...current, ...previous].map((point) => point.offset);
  const first = Math.min(0, ...offsets);
  const last = Math.max(first, ...offsets);
  const x = (position) =>
    last === first
      ? (left + right) / 2
      : left + ((position - first) / (last - first)) * (right - left);
  const floor = ticks[0];
  const ceiling = ticks.at(-1);
  const y = (value) =>
    bottom - ((value - floor) / (ceiling - floor)) * (bottom - top);

  const labels = node("g", { class: "mb-chart-axis" });
  for (const tick of ticks) {
    const level = y(tick);
    labels.append(
      node("line", {
        x1: left,
        x2: right,
        y1: level,
        y2: level,
        stroke: border,
      }),
      node(
        "text",
        { x: left - 8, y: level, dy: ".35em", "text-anchor": "end" },
        axisNumbers.format(tick),
      ),
    );
  }
  // Missing dates leave uneven gaps. Check the drawn positions, reserving
  // room for the last label even when there is just one late observation.
  const timeline = current.length ? current : previous;
  const dates = timeline.map((point) => shortDate.format(point.date));
  const slot = Math.max(...dates.map((date) => date.length)) * 7.5 + 12;
  const end = x(timeline.at(-1).offset);
  let next = 0;
  timeline.forEach((point, index) => {
    const position = x(point.offset);
    const final = index === timeline.length - 1;
    if (!final && (position < next || end - position < slot * 1.5)) return;
    const alignEnd = final && (index > 0 || position + slot / 2 > width);
    labels.append(
      node(
        "text",
        {
          x: position,
          y: bottom + 20,
          "text-anchor": alignEnd ? "end" : "middle",
        },
        dates[index],
      ),
    );
    next = position + slot;
  });
  plot.append(labels);
  if (comparison)
    plot.append(line(previous, comparisonLabel, { x, y }, numbers, true));
  plot.append(line(current, "Current period", { x, y }, numbers));
  if (comparison) {
    const legend = node("g", {
      transform: `translate(${left} ${height - (stacked ? 33 : 15)})`,
      class: "mb-chart-label",
    });
    [
      { title: "Current period", x: 0, y: 0, color: accent },
      {
        title: comparisonLabel,
        x: stacked ? 0 : 120,
        y: stacked ? 18 : 0,
        color: muted,
        dash: "5 4",
      },
    ].forEach(({ title, x, y, color, dash }) => {
      legend.append(
        node("line", {
          x1: x,
          x2: x + 16,
          y1: y,
          y2: y,
          stroke: color,
          "stroke-width": 2,
          ...(dash ? { "stroke-dasharray": dash } : {}),
        }),
        node("text", { x: x + 21, y, dy: ".35em" }, title),
      );
    });
    plot.append(legend);
  }
}

picker.addEventListener("change", draw);
new ResizeObserver(draw).observe(plot);
draw();
