// template: ecommerce@1
/* global Anfra, document, Option, ResizeObserver */
// Draw the trend the page supplies as steps: each value holds level until the
// next one. The host still owns its reads and filters.
const { data: entries, filters, inputs } = Anfra.block;
const grain = inputs.grain ?? "day";
const svgNamespace = "http://www.w3.org/2000/svg";
// The two lines' names, as the page's own trends name the earlier one.
const currentLabel =
  filters.period === "year_to_date" ? "This year" : "This period";
const comparisonLabel =
  grain === "month" || filters.compare === "prior_year"
    ? "Last year"
    : "Previous period";
const accent = "var(--mb-current)";
const muted = "var(--mb-previous)";
// Barely there: the lines only carry the eye to the scale.
const faint =
  "color-mix(in oklab, var(--mb-chart-grid) 45%, var(--mb-surface))";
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

const style = document.createElement("style");
style.textContent = `
  .steps { margin: 0; height: 100vh; box-sizing: border-box; padding: var(--mb-space-2); display: flex; flex-direction: column; font: 400 var(--mb-type-ui)/var(--mb-leading-ui) var(--mb-font-text); color: var(--mb-ink) }
  .steps select { align-self: flex-start; max-width: 100%; min-height: 36px; margin-block-end: var(--mb-space-2); padding: 0 var(--mb-space-3); border: 1px solid var(--mb-input); border-radius: var(--mb-radius-control); background: var(--mb-surface); color: var(--mb-ink); font: inherit }
  .steps > svg { display: block; flex: 1 1 0; min-height: 0 }
  .key { display: flex; flex-wrap: wrap; gap: var(--mb-space-1) var(--mb-space-4); padding-inline-start: 56px; font-size: var(--mb-type-meta); line-height: var(--mb-leading-meta); color: var(--mb-chart-text) }
  .key span { display: inline-flex; align-items: center; gap: var(--mb-space-2) }
  .key i { width: 16px; border-top: 2px solid var(--mb-current) }
  .key i[data-previous] { border-top: 2px dashed var(--mb-previous) }
`;
document.head.append(style);

// The frame's height is the block's: the chart takes what the picker and
// the key leave.
const figure = document.createElement("figure");
figure.className = "steps";
const picker = document.createElement("select");
picker.setAttribute("aria-label", "Metric");
entries.forEach(({ label }, index) => picker.add(new Option(label, index)));
if (entries.length > 1) figure.append(picker);
const plot = node("svg", {
  role: "img",
  "aria-labelledby": "trend-title",
  "aria-describedby": "trend-description",
  width: "100%",
});
const key = document.createElement("figcaption");
key.className = "key";
figure.append(plot, key);
document.body.append(figure);

function names(...lines) {
  key.replaceChildren(
    ...lines.map((name) => {
      const item = document.createElement("span");
      const swatch = document.createElement("i");
      if (name === comparisonLabel) swatch.dataset.previous = "";
      item.append(swatch, name);
      return item;
    }),
  );
}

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

function line(points, name, { x, y }, numbers, dashed = false) {
  const color = dashed ? muted : accent;
  const group = node("g");
  const runs = [];
  let before;
  for (const point of points) {
    if (!measured(point)) {
      before = undefined;
      continue;
    }
    const start = x(point.offset);
    const end = x(point.offset + 1);
    const level = y(point.value);
    runs.push(
      before === point.offset - 1
        ? `V${level} H${end}`
        : `M${start} ${level} H${end}`,
    );
    before = point.offset;
    // Nothing is drawn on the steps themselves: each answers on hover.
    const answer = node("rect", {
      x: start,
      y: level - 10,
      width: Math.max(1, end - start),
      height: 20,
      fill: "transparent",
    });
    answer.append(
      node(
        "title",
        {},
        `${name}, ${fullDate.format(point.date)}: ${numbers.format(point.value)}`,
      ),
    );
    group.append(answer);
  }
  group.prepend(
    node("path", {
      d: runs.join(" "),
      fill: "none",
      stroke: color,
      "stroke-width": dashed ? 1.5 : 2,
      "stroke-linejoin": "round",
      ...(dashed ? { "stroke-dasharray": "5 4" } : {}),
    }),
  );
  return group;
}

// The plot's size, read after the key is set: the key's lines take their share
// of the frame first, so the drawing never scales to fit.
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
    names(currentLabel);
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
  const summary = latest
    ? `The latest value was ${numbers.format(latest.value)} ${grain === "month" ? "in" : "on"} ${fullDate.format(latest.date)}.`
    : "There is no value in the selected period.";
  description.textContent = [
    "Step chart for the selected period.",
    comparison ? "A dashed line shows the comparison period." : "",
    summary,
  ]
    .filter(Boolean)
    .join(" ");
  names(currentLabel, ...(comparison ? [comparisonLabel] : []));
  const { width, height } = measure();

  const ticks = axis(observations.map(({ value }) => value));
  // Only the latest step carries its number, just after it.
  const latestText = latest ? axisNumbers.format(latest.value) : "";
  const left = 56;
  const right = width - (latest ? latestText.length * 7.5 + 14 : 8);
  const top = 12;
  const bottom = height - 26;
  const offsets = [...current, ...previous].map((point) => point.offset);
  const first = Math.min(0, ...offsets);
  const last = Math.max(first, ...offsets) + 1;
  const x = (position) =>
    left + ((position - first) / (last - first)) * (right - left);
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
        stroke: faint,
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
  const middle = (point) => x(point.offset + 0.5);
  const end = middle(timeline.at(-1));
  let next = 0;
  timeline.forEach((point, index) => {
    const position = middle(point);
    const final = index === timeline.length - 1;
    if (!final && (position < next || end - position < slot * 1.5)) return;
    const alignEnd = final && position + slot / 2 > width;
    labels.append(
      node(
        "text",
        {
          x: position,
          y: bottom + 18,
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
  plot.append(line(current, currentLabel, { x, y }, numbers));
  if (latest)
    plot.append(
      node("circle", {
        cx: x(latest.offset + 1),
        cy: y(latest.value),
        r: 3.5,
        fill: accent,
      }),
      node(
        "text",
        {
          x: x(latest.offset + 1) + 9,
          y: y(latest.value),
          dy: ".35em",
          class: "mb-chart-value",
        },
        latestText,
      ),
    );
}

picker.addEventListener("change", draw);
new ResizeObserver(draw).observe(plot);
draw();
