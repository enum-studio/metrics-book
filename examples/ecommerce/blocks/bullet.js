// template: ecommerce@1
/* global Anfra, document, ResizeObserver */
// Draw each step of a trend as a bullet: the actual as a bar, the plan as a
// tick across it. One colour: full where the bar is on or above plan, a light
// tint of it where it is below. The colour says where a month ended, not
// whether that is good: a budget can be overspent. The page lists its metrics
// in threes: the actual, its plan and the plan's variance (positive when
// above). The reader picks a set.
const { data: entries, inputs } = Anfra.block;
const grain = inputs.grain ?? "month";
const svgNamespace = "http://www.w3.org/2000/svg";
const locale = new Intl.NumberFormat().resolvedOptions().locale;
const stepName = new Intl.DateTimeFormat(locale, {
  timeZone: "UTC",
  month: "short",
  ...(grain === "month" ? {} : { day: "numeric" }),
});
const lastDay = new Intl.DateTimeFormat(locale, {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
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

const above = "var(--mb-current)";
const below = "color-mix(in oklab, var(--mb-current) 46%, var(--mb-surface))";

const style = document.createElement("style");
style.textContent = `
  .bullet { margin: 0; height: 100vh; box-sizing: border-box; padding: var(--mb-space-2) var(--mb-space-2) var(--mb-space-1); display: flex; flex-direction: column; font: 400 var(--mb-type-ui)/var(--mb-leading-ui) var(--mb-font-text); color: var(--mb-ink) }
  .bullet .mb-segmented { align-self: flex-start; margin-block-end: var(--mb-space-2) }
  .bullet > svg { display: block; flex: 1 1 0; min-height: 0 }
  .key { display: flex; flex-wrap: wrap; gap: var(--mb-space-1) var(--mb-space-4); padding-inline-start: 56px; font-size: var(--mb-type-meta); line-height: var(--mb-leading-meta); color: var(--mb-chart-text) }
  .key span { display: inline-flex; align-items: center; gap: var(--mb-space-2) }
  .key i { width: 10px; height: 10px; border-radius: 2px; background: var(--mark) }
  .key i[data-tick] { width: 14px; height: 2.5px }
`;
document.head.append(style);

const figure = document.createElement("figure");
figure.className = "bullet";
let chosen = 0;
const picker = document.createElement("div");
picker.className = "mb-segmented";
picker.setAttribute("role", "group");
picker.setAttribute("aria-label", "Metric");
pairs.forEach(({ actual }, index) => {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = actual.label;
  button.setAttribute("aria-pressed", String(index === chosen));
  button.addEventListener("click", () => {
    chosen = index;
    [...picker.children].forEach((each, at) =>
      each.setAttribute("aria-pressed", String(at === chosen)),
    );
    draw();
  });
  picker.append(button);
});
if (pairs.length > 1) figure.append(picker);
const plot = node("svg", {
  role: "img",
  "aria-labelledby": "bullet-title",
  "aria-describedby": "bullet-description",
  width: "100%",
});
// The key stands under the plot, a line of names and no sentence.
const key = document.createElement("figcaption");
key.className = "key";
for (const { text, mark, tick } of [
  { text: "On or above plan", mark: above },
  { text: "Below plan", mark: below },
  { text: "Plan", mark: "var(--mb-ink)", tick: true },
]) {
  const item = document.createElement("span");
  const swatch = document.createElement("i");
  swatch.style.setProperty("--mark", mark);
  if (tick) swatch.dataset.tick = "";
  item.append(swatch, text);
  key.append(item);
}
figure.append(plot, key);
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
  const { actual, plan, variance } = pairs[chosen] ?? {};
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
  // The latest bar's number stands beside it. With no month after it, room is
  // kept at the right.
  const latest = shown.findLast(measured);
  const latestText = latest ? compact.format(latest.value) : "";
  const labelWidth = latestText.length * 7.5 + 8;
  const left = 56;
  const top = 10;
  const bottom = height - 24;
  const y = (value) => bottom - (value / ceiling) * (bottom - top);
  let right = width - 8;
  let slot = (right - left) / shown.length;
  let barWidth = Math.max(4, Math.min(48, slot * 0.56));
  const after = shown.length - 1 - shown.indexOf(latest);
  const free = slot * (after + 0.5) - barWidth / 2;
  if (latest && free < labelWidth) {
    right -= labelWidth - free;
    slot = (right - left) / shown.length;
    barWidth = Math.max(4, Math.min(48, slot * 0.56));
  }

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
  const every = Math.ceil(34 / slot);
  shown.forEach((step, index) => {
    if ((shown.length - 1 - index) % every !== 0) return;
    axis.append(
      node(
        "text",
        {
          x: left + slot * (index + 0.5),
          y: bottom + 17,
          "text-anchor": "middle",
        },
        stepName.format(new Date(step.date)),
      ),
    );
  });
  plot.append(axis);

  // The step the period ends in holds its days so far: it says to which day.
  const end = actual.range?.end;
  const lastOf = (date) => {
    const at = new Date(date);
    if (grain === "month") at.setUTCMonth(at.getUTCMonth() + 1);
    else at.setUTCDate(at.getUTCDate() + (grain === "week" ? 7 : 1));
    return at.getTime() - 86_400_000;
  };
  const named = ({ date }) => {
    const name = fullDate.format(new Date(date));
    return end &&
      Date.parse(end) >= Date.parse(date) &&
      lastOf(date) > Date.parse(end)
      ? `${name} to ${lastDay.format(new Date(end))}`
      : name;
  };
  const percents = formatter(variance?.format);
  const ahead = (step) =>
    step.variance == null ? step.value >= step.plan : step.variance >= 0;
  shown.forEach((step, index) => {
    const centre = left + slot * (index + 0.5);
    const group = node("g");
    const when = named(step);
    const against =
      step.plan == null
        ? "no plan"
        : `plan ${numbers.format(step.plan)}${
            step.variance == null
              ? ""
              : `, ${percents.format(Math.abs(step.variance))} ${step.variance >= 0 ? "above" : "below"} it`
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
          fill: step.plan == null ? above : ahead(step) ? above : below,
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

  // Only the latest bar carries its number, level with the bar's top; a plan
  // tick in the way moves it down. The rest answer on hover.
  if (latest) {
    const index = shown.indexOf(latest);
    const x = left + slot * (index + 0.5) + barWidth / 2 + 6;
    const reach = Math.ceil((labelWidth + barWidth / 2) / slot);
    const near = shown
      .slice(index, index + reach + 1)
      .flatMap((step) => (step.plan == null ? [] : [y(step.plan)]));
    let level = Math.min(y(Math.max(latest.value, 0)) + 8, bottom - 8);
    while (
      level < bottom - 8 &&
      near.some((tick) => Math.abs(tick - level) < 10)
    )
      level += 1;
    plot.append(
      node(
        "text",
        { x, y: level, dy: ".35em", class: "mb-chart-value" },
        latestText,
      ),
    );
  }

  const summary = latest
    ? latest.plan == null
      ? `The latest value was ${numbers.format(latest.value)} in ${named(latest)}, with no plan set.`
      : `The latest value was ${numbers.format(latest.value)} in ${named(latest)}, ${ahead(latest) ? "on or above" : "below"} a plan of ${numbers.format(latest.plan)}.`
    : "There is no value in the selected period.";
  description.textContent = `Bars of each ${grain} against its plan. ${summary}`;
}

new ResizeObserver(draw).observe(plot);
draw();
