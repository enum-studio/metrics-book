// template: ecommerce@1
/* global Anfra, document */
// How much of each product to order, for the weeks of stock the reader chooses.
// The host checks every read, every saved decision and every page it opens.
const { inputs, actions = [], snapshot = false } = Anfra.block;
const { weeks: choices, start_at: startAt } = inputs.settings;
const SAVE = "save_reorder_decision";
const canSave = actions.includes(SAVE);
const whole = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const one = new Intl.NumberFormat("en", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const money = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "EUR",
  currencyDisplay: "code",
  maximumFractionDigits: 0,
});

const style = document.createElement("style");
style.textContent = `
  html, body { height: 100%; margin: 0 }
  .planner { height: 100%; display: flex; flex-direction: column; gap: var(--mb-space-4); box-sizing: border-box; padding: var(--mb-space-4) var(--mb-space-6) 0; font: 400 var(--mb-type-ui)/var(--mb-leading-ui) var(--mb-font-text); color: var(--mb-ink) }
  .controls { display: flex; flex-wrap: wrap; gap: var(--mb-space-3) var(--mb-space-6); align-items: end }
  .control { display: grid; gap: var(--mb-space-1); border: 0; margin: 0; padding: 0; min-width: 0 }
  .control > span, .control > legend { padding: 0; margin: 0 0 var(--mb-space-1); color: var(--mb-ink-secondary) }
  .control select { min-height: 36px; padding: 0 var(--mb-space-3); border: 1px solid var(--mb-input); border-radius: var(--mb-radius-control); background: var(--mb-surface); color: var(--mb-ink); font: inherit }
  .control select:focus-visible { outline: var(--mb-focus-width) solid var(--mb-accent); outline-offset: var(--mb-focus-offset) }
  .sum { margin: 0; font: 400 var(--mb-type-heading)/var(--mb-leading-heading) var(--mb-font-text); color: var(--mb-ink) }
  .sum strong { font-weight: 600 }
  .list { flex: 1 1 0; min-height: 0; overflow-y: auto }
  .list thead th { position: sticky; top: 0; z-index: 1 }
  .open { all: unset; cursor: pointer; font-weight: 600; color: var(--mb-ink); text-decoration: underline; text-decoration-color: var(--mb-ink-muted); text-underline-offset: 3px }
  .open:hover { text-decoration-color: currentColor }
  .open:focus-visible { outline: var(--mb-focus-width) solid var(--mb-accent); outline-offset: var(--mb-focus-offset) }
  .under { display: block; color: var(--mb-ink-muted); font-size: var(--mb-type-meta); line-height: var(--mb-leading-meta) }
  .order { font-weight: 600 }
  .summary { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums }
  .summary :is(th, td) { text-align: end; padding: var(--mb-space-2); border-bottom: 1px solid var(--mb-border) }
  .summary :is(th, td):first-child { text-align: start; max-width: 24ch; overflow: hidden; white-space: nowrap; text-overflow: ellipsis }
  .summary caption { text-align: start; margin-block-end: var(--mb-space-2); color: var(--mb-ink-secondary) }
  .refused { color: var(--mb-worse) }
  @media (max-width: 640px) {
    .planner { padding: var(--mb-space-3) var(--mb-space-3) 0 }
    .control, .control select { width: 100% }
    .control select { min-height: 44px; box-sizing: border-box }
    .mb-segmented { display: flex } .mb-segmented button { flex: 1; min-height: 44px }
  }
`;
document.head.append(style);

function element(name, properties = {}, ...children) {
  const made = document.createElement(name);
  for (const [key, value] of Object.entries(properties))
    if (key in made) made[key] = value;
    else made.setAttribute(key, value);
  made.append(...children);
  return made;
}

const app = Anfra.createApp({ title: "Reorder planner" });
const day = "fct_ecommerce_high_level__variant_days.calendar_date";

// Every variant has a row for every day up to the last one, so its latest stock
// is that day's. The planner reads the day first and keeps to it. Asked in one
// query, "the latest day of each variant" reads every day of every variant,
// which takes longer on Postgres than a query may.
const lastDay = app.createQuery("last_day", {
  dataset: "ecommerce_inventory",
  aql: `explore { measures { day: max(${day}) } }`,
});
let stock;

function stockQuery(last) {
  return app.createQuery("stock", {
    dataset: "ecommerce_inventory",
    aql: `
    explore {
      dimensions {
        variant_id: dim_products_base__variants.variant_id,
        product_id: dim_products_base__variants.product_id,
        product_title: dim_products_base__variants.product_title,
        product_category: dim_products_base__variants.product_category,
        unit_cost: dim_products_base__variants.unit_cost_excl_vat_eur
      }
      measures {
        on_hand: latest_number_of_units_on_hand,
        per_week: average_number_of_units_sold_per_week
      }
      filters {
        dim_products_base__variants.is_active_variant == true,
        ${day} == @${last}
      }
    }
  `,
  });
}

// What the screen shows: the stock once it is asked for, the day's read until
// then, and no rows when the warehouse holds no day.
function read() {
  if (stock) return stock;
  if (lastDay.state !== "success")
    return { state: lastDay.state, error: lastDay.error };
  return lastDay.result.rows[0]?.day
    ? { state: "executing" }
    : { state: "success", result: { rows: [] } };
}

// A size that sells out hides inside a product with plenty of the other sizes,
// so the units to order are worked out per size and then added up.
function plan(rows, weeks) {
  const products = new Map();
  for (const row of rows) {
    const onHand = Number(row.on_hand ?? 0);
    const perWeek = Number(row.per_week ?? 0);
    const units = Math.max(0, Math.ceil(weeks * perWeek - onHand));
    const product = products.get(row.product_id) ?? {
      id: row.product_id,
      title: row.product_title,
      category: row.product_category,
      onHand: 0,
      perWeek: 0,
      units: 0,
      cost: 0,
      sizes: 0,
      short: 0,
    };
    product.onHand += onHand;
    product.perWeek += perWeek;
    product.units += units;
    product.cost += units * Number(row.unit_cost ?? 0);
    product.sizes += 1;
    product.short += units > 0 ? 1 : 0;
    products.set(row.product_id, product);
  }
  return [...products.values()]
    .filter((product) => product.units > 0)
    .map((product) => ({ ...product, left: product.onHand / product.perWeek }))
    .sort((a, b) => a.left - b.left || b.cost - a.cost);
}

let weeks = startAt;
let category = "";
const saved = new Map();

const segments = element("div", {
  className: "mb-segmented",
  role: "group",
  "data-style": "joined",
});
for (const choice of choices)
  segments.append(
    element("button", {
      type: "button",
      textContent: `${choice} weeks`,
      onclick: () => {
        weeks = choice;
        render();
      },
    }),
  );
const picker = element("select", {
  onchange: () => {
    category = picker.value;
    render();
  },
});
const sum = element("p", { className: "sum", role: "status" });
const list = element(
  "div",
  snapshot ? {} : { className: "list mb-table", tabIndex: 0 },
);
list.setAttribute("aria-label", "Products to order");
document.body.append(
  element(
    "main",
    { className: "planner" },
    snapshot
      ? element("strong", {
          textContent: `Stock target: ${String(weeks)} weeks · All categories`,
        })
      : element(
          "div",
          { className: "controls" },
          element(
            "fieldset",
            { className: "control" },
            element("legend", {
              className: "mb-type-ui",
              textContent: "Stock to hold",
            }),
            segments,
          ),
          element(
            "label",
            { className: "control mb-type-ui" },
            element("span", { textContent: "Category" }),
            picker,
          ),
        ),
    sum,
    list,
  ),
);

const words = (value) =>
  value === null ? "No category" : value.replaceAll("_", " ");

function title(product) {
  if (!inputs.link) return element("strong", { textContent: product.title });
  return element("button", {
    className: "open",
    type: "button",
    textContent: product.title,
    onclick: () => Anfra.block.open(product.id),
  });
}

function saveCell(product) {
  const cell = element("td");
  const key = `${product.id} ${weeks}`;
  const state = saved.get(key);
  if (state?.done) {
    cell.append(
      element("span", {
        className: "mb-status",
        "data-status": "better",
        textContent: `Saved ${whole.format(product.units)}`,
      }),
    );
    return cell;
  }
  const button = element("button", {
    className: "mb-button",
    type: "button",
    textContent: state?.busy ? "Saving" : "Save",
    disabled: state?.busy === true,
    ariaLabel: `Save ${whole.format(product.units)} units of ${product.title}`,
    onclick: async () => {
      saved.set(key, { busy: true });
      const answer = Anfra.block.action(SAVE, {
        entity_key: product.id,
        fields: { units: product.units, weeks_of_stock: weeks },
      });
      render();
      try {
        await answer;
        saved.set(key, { done: true });
      } catch (error) {
        saved.set(key, { refused: error.message });
      }
      render();
    },
  });
  cell.append(button);
  if (state?.refused)
    cell.append(
      element("span", {
        className: "under refused",
        role: "alert",
        textContent: `Not saved. ${state.refused}`,
      }),
    );
  return cell;
}

function number(label, text, className = "") {
  return element("td", {
    className: `mb-table-num ${className}`,
    "data-label": label,
    textContent: text,
  });
}

// The saved page is one fixed-height frame. Account for every product in
// the totals and group the smaller categories when the list would be long.
function summary(products) {
  const groups = new Map();
  for (const product of products) {
    const group = groups.get(product.category) ?? {
      name: words(product.category),
      count: 0,
      units: 0,
      cost: 0,
    };
    group.count += 1;
    group.units += product.units;
    group.cost += product.cost;
    groups.set(product.category, group);
  }
  const rows = [...groups.values()].sort(
    (a, b) => b.units - a.units || a.name.localeCompare(b.name),
  );
  if (rows.length > 7) {
    const rest = { name: "Remaining categories", count: 0, units: 0, cost: 0 };
    for (const row of rows.splice(6)) {
      rest.count += row.count;
      rest.units += row.units;
      rest.cost += row.cost;
    }
    rows.push(rest);
  }
  return element(
    "table",
    { className: "summary" },
    element("caption", {
      textContent:
        "Order by category. Open the planner for the full product list.",
    }),
    element(
      "thead",
      {},
      element(
        "tr",
        {},
        ...["Category", "Products", "Units", "Cost"].map((textContent) =>
          element("th", { scope: "col", textContent }),
        ),
      ),
    ),
    element(
      "tbody",
      {},
      ...rows.map((row) =>
        element(
          "tr",
          {},
          element("th", { scope: "row", textContent: row.name }),
          element("td", { textContent: whole.format(row.count) }),
          element("td", { textContent: whole.format(row.units) }),
          element("td", { textContent: money.format(row.cost) }),
        ),
      ),
    ),
  );
}

function render() {
  const answer = read();
  if (answer.state !== "success") {
    category = "";
    picker.replaceChildren();
    picker.disabled = true;
    sum.textContent = "";
  }
  if (answer.state === "error") {
    list.replaceChildren(
      element("p", {
        className: "mb-error",
        textContent: answer.error.message,
      }),
    );
    return;
  }
  if (answer.state !== "success") {
    list.replaceChildren(
      element("div", { className: "mb-loading", ariaLabel: "Loading stock" }),
    );
    return;
  }
  for (const [index, button] of [...segments.children].entries())
    button.ariaPressed = String(choices[index] === weeks);
  const planned = plan(answer.result.rows, weeks);
  const categories = [
    ...new Set(answer.result.rows.map((row) => row.product_category)),
  ].sort();
  if (!categories.some((each) => String(each) === category)) category = "";
  picker.disabled = categories.length === 0;
  picker.replaceChildren(
    element("option", { value: "", textContent: "All categories" }),
    ...categories.map((each) =>
      element("option", {
        value: String(each),
        textContent: words(each),
        selected: String(each) === category,
      }),
    ),
  );
  if (answer.result.rows.length === 0) {
    sum.textContent = "";
    list.replaceChildren(
      element("p", {
        className: "mb-empty",
        textContent: "No stock data for this period.",
      }),
    );
    return;
  }
  const shown = planned.filter(
    (product) => category === "" || String(product.category) === category,
  );
  const units = shown.reduce((total, product) => total + product.units, 0);
  const cost = shown.reduce((total, product) => total + product.cost, 0);
  if (shown.length === 0) {
    sum.textContent = `No orders needed for ${String(weeks)} weeks of stock.`;
    list.replaceChildren(
      element("p", {
        className: "mb-empty",
        textContent: snapshot
          ? "No product falls below the stock target."
          : "Choose more weeks to look further ahead.",
      }),
    );
    return;
  }
  sum.replaceChildren(
    "Order ",
    element("strong", { textContent: `${whole.format(units)} units` }),
    ` of ${whole.format(shown.length)} products for `,
    element("strong", { textContent: money.format(cost) }),
    ".",
  );
  if (snapshot) {
    list.replaceChildren(summary(shown));
    return;
  }
  const heads = [
    ["Product"],
    ["On hand", true],
    ["Sold a week", true],
    ["Weeks left", true],
    ["To order", true],
    ["Cost", true],
    ...(canSave ? [["Decision"]] : []),
  ];
  const top = list.scrollTop;
  list.replaceChildren(
    element(
      "table",
      {},
      element(
        "thead",
        {},
        element(
          "tr",
          {},
          ...heads.map(([text, numeric]) =>
            element("th", {
              scope: "col",
              className: numeric ? "mb-table-num" : "",
              textContent: text,
            }),
          ),
        ),
      ),
      element(
        "tbody",
        {},
        ...shown.map((product) =>
          element(
            "tr",
            {},
            element(
              "td",
              {},
              title(product),
              element("span", {
                className: "under",
                textContent: `${words(product.category)}, ${String(product.short)} of ${String(product.sizes)} sizes and colours short`,
              }),
            ),
            number("On hand", whole.format(product.onHand)),
            number("Sold a week", one.format(product.perWeek)),
            number("Weeks left", one.format(product.left)),
            number("To order", whole.format(product.units), "order"),
            number("Cost", money.format(product.cost)),
            ...(canSave ? [saveCell(product)] : []),
          ),
        ),
      ),
    ),
  );
  list.scrollTop = top;
}

app.subscribe(render);
render();
app.execute().then(() => {
  const last = lastDay.result?.rows[0]?.day;
  if (!last) return;
  stock = stockQuery(last);
  return app.execute();
});
