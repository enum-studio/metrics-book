/* global document, window, Anfra, mb */
// A figure against what is normal for similar ones, drawn from a table that
// says by role what each column is (see `mb blocks list`, table, `role`).
// A chart from 640 px of width, a table below it: never both. It holds no
// limit, no metric definition and no heading of its own; the data and the page
// file say them. Copy it into a project as blocks/comparison.js.
//
// Roles read: metric (the figure's governed name), own, low and high (the
// normal range), healthy_low and healthy_high (limits the metric itself calls
// healthy), group and count (who it is compared with), small (the data says the
// row rests on too few data points) and small_reason (why, in words).
// data-mb-key on each line says which row it is, so the page opens its menu there.
const WIDE = 640;
const BAND = [32, 68];
const style = document.createElement("style");
style.textContent = `
  body { margin: 0; color: var(--mb-ink); font: var(--mb-type-ui) / var(--mb-leading-ui) var(--mb-font-text); }
  .cmp { display: grid; gap: var(--mb-space-3); padding: var(--mb-space-3); }
  .row { display: grid; grid-template-columns: minmax(7rem, 12rem) minmax(8rem, 1fr) minmax(9rem, 13rem); gap: var(--mb-space-5); align-items: start; padding-block: var(--mb-space-2); }
  .name { overflow-wrap: break-word; font-weight: 600; line-height: var(--mb-space-6); }
  .track { position: relative; height: var(--mb-space-6); }
  .row:not(.few-row) .track::before { content: ""; position: absolute; left: 0; right: 0; top: calc(var(--mb-space-6) / 2); border-top: 1px solid var(--mb-border); }
  .band { position: absolute; top: calc(var(--mb-space-6) / 2 - var(--mb-space-2)); height: var(--mb-space-4); border-radius: var(--mb-radius-chip); background: color-mix(in srgb, var(--mb-ink-secondary) 24%, var(--mb-page)); }
  .end { position: absolute; top: calc(var(--mb-space-6) / 2 + var(--mb-space-3)); transform: translateX(-50%); color: var(--mb-ink-muted); font-size: var(--mb-type-meta); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .mark { position: absolute; top: calc(var(--mb-space-6) / 2); width: var(--mb-space-4); height: var(--mb-space-4); margin: calc(var(--mb-space-4) / -2) 0 0 calc(var(--mb-space-4) / -2); box-sizing: border-box; border: 2px solid var(--mb-page); border-radius: 50%; background: var(--mb-ink); }
  .mark.better { background: var(--mb-better); }
  .mark.worse { background: var(--mb-worse); }
  .mark.few { background: var(--mb-ink-muted); }
  .value { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--mb-space-2); line-height: var(--mb-space-6); }
  .number { appearance: none; border: 0; padding: 0; background: none; color: inherit; font: inherit; font-variant-numeric: tabular-nums; cursor: pointer; text-decoration: underline dotted; text-underline-offset: 0.2em; }
  .few-row .number, .few-row .name { color: var(--mb-ink-muted); }
  .word { color: var(--mb-ink-secondary); font-size: var(--mb-type-meta); }
  .word.better { color: var(--mb-better); }
  .word.worse { color: var(--mb-worse); }
  .ring { appearance: none; display: inline-block; box-sizing: border-box; width: 0.7em; height: 0.7em; padding: 0; margin-left: 0.3em; border: 1.5px solid currentColor; border-radius: 50%; background: none; color: var(--mb-ink-muted); vertical-align: baseline; }
  button.ring { cursor: help; }
  .why { grid-column: 1 / -1; color: var(--mb-ink-secondary); font-size: var(--mb-type-meta); }
  .legend { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--mb-space-2) var(--mb-space-5); color: var(--mb-ink-secondary); font-size: var(--mb-type-meta); }
  .legend .ring { margin: 0 0.3em 0 0; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: var(--mb-space-2) var(--mb-space-3); text-align: left; vertical-align: baseline; border-bottom: 1px solid var(--mb-border); }
  th { font-size: var(--mb-type-meta); font-weight: 600; color: var(--mb-ink-secondary); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.compared .word { display: block; }
  td.compared .sub { display: block; color: var(--mb-ink-muted); font-size: var(--mb-type-meta); font-variant-numeric: tabular-nums; }
`;
document.head.append(style);
const root = document.createElement("div");
root.className = "cmp";
document.body.append(root);

const settingsOf = () => {
  const given = (Anfra.block.inputs ?? {}).settings;
  return Array.isArray(given)
    ? Object.fromEntries(given.map((entry) => [entry.name, entry.value]))
    : (given ?? {});
};
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const number = (value) =>
  value === null || value === undefined || value === "" ? NaN : Number(value);

// mb.metric answers later, so a drawing waits for every name it shows; of two
// draws started close together only the newest one writes.
let latest = 0;
async function draw(block) {
  const turn = ++latest;
  const { data } = block;
  const role = data.roles ?? {};
  const infos = await Promise.all(
    data.rows.map((row) => {
      const given = String(row[role.metric] ?? "");
      return given === ""
        ? undefined
        : Promise.resolve(mb.metric(given)).catch(() => undefined);
    }),
  );
  if (turn !== latest) return;
  const heading = (name) =>
    (data.columns.find((column) => column.name === name) ?? {}).heading ?? "";
  const cell = (row, name) => (name === undefined ? undefined : row[name]);
  const rows = data.rows.map((row, index) => {
    const name = String(cell(row, role.metric) ?? "");
    const info = infos[index];
    const own = number(cell(row, role.own));
    const low = number(cell(row, role.low));
    const high = number(cell(row, role.high));
    const healthy = [
      number(cell(row, role.healthy_low)),
      number(cell(row, role.healthy_high)),
    ];
    const flagged =
      cell(row, role.small) === true || cell(row, role.small) === "true";
    const ranged =
      Number.isFinite(own) && Number.isFinite(low) && Number.isFinite(high);
    const few = flagged || !ranged;
    const word = few
      ? "Not compared"
      : own > high
        ? "Above"
        : own < low
          ? "Below"
          : "Normal";
    // Colour comes from the metric's direction and only outside what is normal.
    const direction = info ? info.direction : null;
    let tone = "";
    if (!few && direction === "higher_is_better")
      tone = word === "Above" ? "better" : word === "Below" ? "worse" : "";
    else if (!few && direction === "lower_is_better")
      tone = word === "Above" ? "worse" : word === "Below" ? "better" : "";
    else if (
      !few &&
      direction === "in_band" &&
      Number.isFinite(healthy[0]) &&
      Number.isFinite(healthy[1])
    )
      tone = own < healthy[0] || own > healthy[1] ? "worse" : "";
    return {
      key: String(row[data.key] ?? ""),
      name,
      info,
      own,
      low,
      high,
      few,
      word,
      tone,
      label: info ? (info.short_name ?? info.name) : name,
      group: cell(row, role.group),
      count: number(cell(row, role.count)),
      reason: String(cell(row, role.small_reason) ?? ""),
      shown: Number.isFinite(own) ? mb.format(own, name) : "",
    };
  });
  // Ranked rows first, the few-data rows after them, in the order given.
  const ordered = [
    ...rows.filter((row) => !row.few),
    ...rows.filter((row) => row.few),
  ];
  const wide = window.innerWidth >= WIDE;

  const name = (row) => {
    const span = el("span", "name", row.label);
    try {
      mb.metricName(span, row.name);
    } catch {
      /* not a plain element */
    }
    return span;
  };
  const numberButton = (row) => {
    const button = el("button", "number", row.shown);
    button.type = "button";
    button.addEventListener("click", () => {
      mb.rows(row.name, []).catch(() => {});
    });
    return button;
  };
  const ring = (row, host) => {
    if (!row.few) return null;
    const button = el("button", "ring");
    button.type = "button";
    const reason = row.reason === "" ? "Few data" : row.reason;
    button.title = reason;
    button.setAttribute("aria-label", reason);
    button.addEventListener("click", () => {
      const open = host.querySelector(".why");
      if (open) open.remove();
      else host.append(el("div", "why", reason));
    });
    return button;
  };

  const first = ordered.find((row) => !row.few && row.group);
  const using = settingsOf();
  const lead = using.compared_with ?? "Normal for";
  const legend = el("div", "legend");
  if (first) legend.append(el("span", "", `${lead} ${String(first.group)}`));
  if (rows.some((row) => row.few)) {
    const few = el("span", "");
    few.append(
      el("span", "ring"),
      document.createTextNode("Few data: not compared"),
    );
    legend.append(few);
  }

  if (wide) {
    const lines = ordered.map((row) => {
      const line = el("div", row.few ? "row few-row" : "row");
      line.dataset.mbKey = row.key;
      const track = el("div", "track");
      if (!row.few) {
        const band = el("div", "band");
        band.style.left = BAND[0] + "%";
        band.style.width = BAND[1] - BAND[0] + "%";
        const span = row.high - row.low;
        const place =
          span > 0
            ? BAND[0] + ((row.own - row.low) / span) * (BAND[1] - BAND[0])
            : 50;
        const mark = el("div", "mark " + row.tone);
        mark.style.left = Math.min(97, Math.max(3, place)) + "%";
        const end = (value, at) => {
          const label = el("span", "end", mb.format(value, row.name));
          label.style.left = at + "%";
          return label;
        };
        track.append(band, end(row.low, BAND[0]), end(row.high, BAND[1]), mark);
      }
      const value = el("div", "value");
      value.append(numberButton(row));
      const dot = ring(row, line);
      if (dot) value.append(dot);
      value.append(el("span", "word " + row.tone, row.word));
      line.append(name(row), track, value);
      return line;
    });
    root.replaceChildren(
      ...lines,
      ...(legend.childNodes.length > 0 ? [legend] : []),
    );
  } else {
    const table = el("table");
    const head = el("tr");
    for (const [text, right] of [
      [heading(role.metric), false],
      [heading(role.own), true],
      [heading(role.group), false],
    ]) {
      head.append(el("th", right ? "num" : "", text));
    }
    table.append(head);
    for (const row of ordered) {
      const line = el("tr", row.few ? "few-row" : "");
      line.dataset.mbKey = row.key;
      const first = el("td");
      first.append(name(row));
      const own = el("td", "num");
      own.append(numberButton(row));
      const dot = ring(row, own);
      if (dot) own.append(dot);
      const compared = el("td", "compared");
      compared.append(el("span", "word " + row.tone, row.word));
      if (!row.few)
        compared.append(
          el(
            "span",
            "sub",
            `${mb.format(row.low, row.name)} to ${mb.format(row.high, row.name)}`,
          ),
        );
      line.append(first, own, compared);
      table.append(line);
    }
    root.replaceChildren(
      table,
      ...(legend.childNodes.length > 0 ? [legend] : []),
    );
  }
  mb.fit();
}
draw(Anfra.block);
mb.onData(draw);
window.addEventListener("resize", () => draw(Anfra.block));
