/* global document */
// A sample app for fill-page-browser.test.ts: a list of made-up products with a
// search, and a product that opens over it. It scrolls inside its own frame.
const NAMES = [
  "Fjord coat",
  "Harbour knit",
  "Dune shirt",
  "Cedar boots",
  "Birch scarf",
  "Amber dress",
  "Elm trousers",
  "Slate jacket",
];
const COLOURS = ["sand", "navy", "olive", "rust", "grey"];
const PRODUCTS = Array.from({ length: 60 }, (_, at) => ({
  name: `${NAMES[at % NAMES.length]}, ${COLOURS[at % COLOURS.length]}`,
  group: ["Outerwear", "Knitwear", "Shirts", "Shoes", "Accessories"][at % 5],
  sales: 48200 - at * 731,
  orders: 612 - at * 9,
  returned: 3 + ((at * 7) % 19),
}));
const money = new Intl.NumberFormat("en-GB", {
  style: "currency",
  currency: "EUR",
  maximumFractionDigits: 0,
});

const style = document.createElement("style");
style.textContent = `
html, body { height: 100%; margin: 0; background: var(--mb-page); color: var(--mb-ink); }
#list { height: 100%; overflow: auto; background: var(--mb-surface); }
.find { position: sticky; top: 0; z-index: 1; padding: 12px 16px; background: var(--mb-surface); }
.find input { box-sizing: border-box; width: min(320px, 100%); height: 36px; padding: 0 12px; border: 1px solid var(--mb-border); border-radius: var(--mb-radius-control); background: var(--mb-surface); color: inherit; font: inherit; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 12px 16px; border-bottom: 1px solid var(--mb-border); text-align: right; white-space: nowrap; }
th { color: var(--mb-ink-secondary); font-weight: 500; }
th:first-child, td:first-child { text-align: left; white-space: normal; }
td button { padding: 0; border: 0; background: none; color: inherit; font: inherit; font-weight: 600; text-align: left; cursor: pointer; }
#shade { position: fixed; inset: 0; z-index: 2; display: flex; justify-content: flex-end; background: color-mix(in srgb, var(--mb-ink) 30%, transparent); }
#panel { box-sizing: border-box; width: min(860px, 100%); height: 100%; overflow: auto; padding: 24px; background: var(--mb-page); }
#panel header { display: flex; justify-content: space-between; align-items: start; }
#panel h2 { margin: 0; font-size: 24px; }
#panel p { margin: 4px 0 20px; color: var(--mb-ink-secondary); }
#panel .close { width: 36px; height: 36px; border: 1px solid var(--mb-border); border-radius: var(--mb-radius-control); background: var(--mb-surface); color: inherit; font-size: 18px; cursor: pointer; }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.card { padding: 16px; border: 1px solid var(--mb-border); border-radius: var(--mb-radius-card); background: var(--mb-surface); }
.card b { display: block; margin-top: 4px; font-size: 22px; }
.card + .card.wide, .facts + .card { margin-top: 12px; }
.bars { display: flex; align-items: end; gap: 6px; height: 220px; margin-top: 16px; }
.bars i { flex: 1; border-radius: 3px 3px 0 0; background: var(--mb-accent); }
@media (max-width: 700px) { .wide-only { display: none; } th, td { padding: 12px; } }
`;
document.head.append(style);

const element = (tag, attributes = {}, ...children) => {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes))
    made.setAttribute(name, value);
  made.append(...children);
  return made;
};

function open(product) {
  const shade = element("div", { id: "shade" });
  const close = element(
    "button",
    { class: "close", "aria-label": "Close" },
    "×",
  );
  close.addEventListener("click", () => shade.remove());
  const card = (label, value) =>
    element("div", { class: "card" }, label, element("b", {}, value));
  const chart = (title, seed) => {
    const bars = element("div", { class: "bars" });
    for (let month = 0; month < 12; month += 1) {
      const bar = element("i");
      bar.style.height = `${45 + 50 * Math.abs(Math.sin(month / 2 + seed))}%`;
      bars.append(bar);
    }
    return element("div", { class: "card wide" }, title, bars);
  };
  shade.append(
    element(
      "div",
      { id: "panel", role: "dialog", "aria-label": product.name },
      element(
        "header",
        {},
        element(
          "div",
          {},
          element("h2", {}, product.name),
          element("p", {}, product.group),
        ),
        close,
      ),
      element(
        "div",
        { class: "facts" },
        card("Net sales", money.format(product.sales)),
        card("Orders", String(product.orders)),
        card("Returned", `${product.returned}%`),
      ),
      chart("Net sales by month", 1),
      chart("Orders by month", 2),
      chart("Returns by month", 3),
    ),
  );
  document.body.append(shade);
}

const rows = element("tbody");
const draw = (search = "") => {
  rows.replaceChildren(
    ...PRODUCTS.filter(({ name }) =>
      name.toLowerCase().includes(search.toLowerCase()),
    ).map((product) => {
      const name = element("button", { type: "button" }, product.name);
      name.addEventListener("click", () => open(product));
      return element(
        "tr",
        {},
        element("td", {}, name),
        element("td", { class: "wide-only" }, product.group),
        element("td", {}, money.format(product.sales)),
        element("td", { class: "wide-only" }, String(product.orders)),
        element("td", {}, `${product.returned}%`),
      );
    }),
  );
};
const find = element("input", {
  type: "search",
  placeholder: "Search products",
  "aria-label": "Search products",
});
find.addEventListener("input", () => draw(find.value));
draw();
document.body.append(
  element(
    "div",
    { id: "list" },
    element("div", { class: "find" }, find),
    element(
      "table",
      {},
      element(
        "thead",
        {},
        element(
          "tr",
          {},
          element("th", {}, "Product"),
          element("th", { class: "wide-only" }, "Group"),
          element("th", {}, "Net sales"),
          element("th", { class: "wide-only" }, "Orders"),
          element("th", {}, "Returned"),
        ),
      ),
      rows,
    ),
  ),
);
