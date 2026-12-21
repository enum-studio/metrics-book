// template: ecommerce@1
/* global Anfra, document, Option, ResizeObserver */
// Draw each step of a trend as a bullet: the actual as a bar, the plan as a
// tick across it, and the bar in the better or worse colour by where it ends
// against the plan. Higher is better. The page lists its metrics in threes:
// the actual, its plan and the plan's variance (positive when ahead). The
// reader picks a set.
const { data: entries, inputs } = Anfra.block;
const grain = inputs.grain ?? "month";
const svgNamespace = "http://www.w3.org/2000/svg";
const locale = new Intl.NumberFormat().resolvedOptions().locale;
const stepName = new Intl.DateTimeFormat(locale, {
  timeZone: "UTC",
  month: "short",
  ...(grain === "month" ? {} : { day: "numeric" }),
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

const pairs = [];
for (let index = 0; index + 2 < entries.length; index += 3)
  pairs.push({
    actual: entries[index],
    plan: entries[index + 1],
    variance: entries[index + 2],
  });

// Gains and losses in the kit's better and worse roles, eased towards the
// surface so they sit calmly beside the page's teal in light and dark.
const better = "color-mix(in oklab, var(--mb-better) 60%, var(--mb-surface))";
const worse = "color-mix(in oklab, var(--mb-worse) 60%, var(--mb-surface))";

const figure = document.createElement("figure");
figure.style.cssText =
  "margin:0;height:100vh;display:flex;flex-direction:column";
const picker = document.createElement("select");
picker.setAttribute("aria-label", "Metric");
picker.style.cssText =
  "margin:var(--mb-space-2) var(--mb-space-3) 0;align-self:flex-start;" +
  "max-width:calc(100% - 2 * var(--mb-space-3));min-height:36px;" +
  "padding:0 var(--mb-space-3);border:1px solid var(--mb-input);" +
  "border-radius:var(--mb-radius-control);background:var(--mb-surface);" +
  "color:var(--mb-ink);font:inherit";
pairs.forEach(({ actual }, index) =>
  picker.add(new Option(actual.label, index)),
);
if (pairs.length > 1) figure.append(picker);
const plot = node("svg", {
  role: "img",
  "aria-labelledby": "bullet-title",
  "aria-describedby": "bullet-description",
  width: "100%",
});
plot.style.cssText = "display:block;flex:1 1 0;min-height:0";
figure.append(plot);
document.body.append(figure);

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

function ticks(largest) {
  const ideal = largest / 4 || 1;
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const unit = [1, 2, 5].find((each) => each * magnitude >= ideal) ?? 10;
  const step = unit * magnitude;
  return Array.from(
    { length: Math.ceil(largest / step) + 1 },
    (_, index) => index * step,
  );
}

const measured = (point) => Number.isFinite(point?.value);

function draw() {
  const { actual, plan, variance } = pairs[Number(picker.value || "0")] ?? {};
  plot.replaceChildren(
    node("title", { id: "bullet-title" }, actual?.label ?? "Against plan"),
    node("desc", { id: "bullet-description" }),
  );
  const description = plot.querySelector("desc");
  const width = Math.max(240, plot.clientWidth);
  const height = Math.max(120, plot.clientHeight);
  plot.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const planned = new Map(
    (plan?.current ?? []).filter(measured).map((p) => [p.date, p.value]),
  );
  const varied = new Map(
    (variance?.current ?? []).filter(measured).map((p) => [p.date, p.value]),
  );
  const steps = (actual?.current ?? []).map((p) => ({
    date: p.date,
    value: p.value,
    plan: planned.get(p.date),
    variance: varied.get(p.date),
  }));
  for (const [date, value] of planned)
    if (!steps.some((step) => step.date === date))
      steps.push({ date, value: Number.NaN, plan: value });
  steps.sort((a, b) => (a.date < b.date ? -1 : 1));
  const shown = steps.filter((step) => measured(step) || step.plan != null);
  if (shown.length === 0) {
    const empty = "No values in this period.";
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

  const numbers = formatter(actual.format);
  const compact = formatter(actual.format, true);
  const largest = Math.max(
    ...shown.flatMap((step) =>
      [step.value, step.plan ?? 0].filter(Number.isFinite),
    ),
    0,
  );
  const scale = ticks(largest);
  const ceiling = scale.at(-1) || 1;
  const left = 56;
  const right = width - 12;
  const top = 28;
  // The key, one row when it fits and two when it does not.
  const key = [
    { text: "On or above plan", color: better },
    { text: "Below plan", color: worse },
    { text: "Plan", tick: true },
  ];
  const keyWidth = key.reduce(
    (sum, { text }) => sum + text.length * 6.6 + 34,
    0,
  );
  const legendRows = keyWidth > width - 68 ? 2 : 1;
  const bottom = height - 28 - 18 * legendRows - 6;
  const y = (value) => bottom - (value / ceiling) * (bottom - top);
  const slot = (right - left) / shown.length;
  const barWidth = Math.max(4, Math.min(40, slot * 0.6));

  const axis = node("g", { class: "mb-chart-axis" });
  axis.append(
    node("line", {
      x1: left,
      x2: right,
      y1: y(0),
      y2: y(0),
      stroke: "color-mix(in oklab, var(--mb-ink) 14%, var(--mb-surface))",
    }),
  );
  for (const tick of scale)
    axis.append(
      node(
        "text",
        { x: left - 8, y: y(tick), dy: ".35em", "text-anchor": "end" },
        compact.format(tick),
      ),
    );
  // A date under a bar only where it fits; the last always shows.
  const every = Math.ceil(30 / slot);
  shown.forEach((step, index) => {
    if ((shown.length - 1 - index) % every !== 0) return;
    axis.append(
      node(
        "text",
        {
          x: left + slot * (index + 0.5),
          y: bottom + 18,
          "text-anchor": "middle",
        },
        stepName.format(new Date(step.date)),
      ),
    );
  });
  plot.append(axis);

  const percents = formatter(variance?.format);
  const ahead = (step) =>
    step.variance == null ? step.value >= step.plan : step.variance >= 0;
  shown.forEach((step, index) => {
    const centre = left + slot * (index + 0.5);
    const group = node("g");
    const when = fullDate.format(new Date(step.date));
    const against =
      step.plan == null
        ? "no plan"
        : `plan ${numbers.format(step.plan)}${
            step.variance == null
              ? ""
              : `, ${percents.format(Math.abs(step.variance))} ${step.variance >= 0 ? "ahead" : "behind"}`
          }`;
    group.append(
      node(
        "title",
        {},
        `${when}: ${measured(step) ? numbers.format(step.value) : "no value"}, ${against}`,
      ),
    );
    if (measured(step))
      group.append(
        node("rect", {
          x: centre - barWidth / 2,
          y: y(Math.max(step.value, 0)),
          width: barWidth,
          height: Math.max(1, y(0) - y(Math.max(step.value, 0))),
          rx: 2,
          fill:
            step.plan == null
              ? "var(--mb-current)"
              : ahead(step)
                ? better
                : worse,
        }),
      );
    if (step.plan != null)
      group.append(
        node("line", {
          x1: centre - Math.min(slot / 2 - 1, barWidth * 0.8),
          x2: centre + Math.min(slot / 2 - 1, barWidth * 0.8),
          y1: y(step.plan),
          y2: y(step.plan),
          stroke: "var(--mb-ink)",
          "stroke-width": 2.5,
          "stroke-linecap": "round",
        }),
      );
    plot.append(group);
  });

  // Only the latest bar carries its number; the rest answer on hover.
  const latest = shown.findLast(measured);
  if (latest) {
    const index = shown.indexOf(latest);
    const centre = left + slot * (index + 0.5);
    const edge = centre > width - 60 ? "end" : "middle";
    plot.append(
      node(
        "text",
        {
          x: edge === "end" ? right : centre,
          y: y(Math.max(latest.value, latest.plan ?? 0)) - 8,
          "text-anchor": edge,
          class: "mb-chart-value",
        },
        compact.format(latest.value),
      ),
    );
  }

  const legend = node("g", { class: "mb-chart-label" });
  let at = left;
  let row = 0;
  key.forEach(({ text, color, tick }) => {
    const size = text.length * 6.6 + 34;
    if (at + size > right && at > left) {
      at = left;
      row += 1;
    }
    const baseline = height - 8 - (legendRows - 1 - row) * 18;
    legend.append(
      tick
        ? node("line", {
            x1: at,
            x2: at + 14,
            y1: baseline - 4,
            y2: baseline - 4,
            stroke: "var(--mb-ink)",
            "stroke-width": 2.5,
            "stroke-linecap": "round",
          })
        : node("rect", {
            x: at,
            y: baseline - 9,
            width: 10,
            height: 10,
            rx: 2,
            fill: color,
          }),
      node("text", { x: at + 19, y: baseline }, text),
    );
    at += size;
  });
  plot.append(legend);

  const summary = latest
    ? latest.plan == null
      ? `The latest value was ${numbers.format(latest.value)} in ${fullDate.format(new Date(latest.date))}, with no plan set.`
      : `The latest value was ${numbers.format(latest.value)} in ${fullDate.format(new Date(latest.date))}, ${ahead(latest) ? "on or above" : "below"} a plan of ${numbers.format(latest.plan)}.`
    : "There is no value in the selected period.";
  description.textContent = `Bars of each ${grain} against its plan. ${summary}`;
}

picker.addEventListener("change", draw);
new ResizeObserver(draw).observe(plot);
draw();
