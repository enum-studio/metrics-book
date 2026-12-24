/**
 * A new order, saved as the person works on it. The sums here are for the eye:
 * the server works them out again from your price list.
 */
import { CURRENCY, type Product, type Supplier } from "./catalog.ts";
import { cents, decimal } from "./money.ts";
import { amount, back, el, totalBox, type Page } from "./page-dom.ts";
import type { Shown } from "./orders.ts";

export type Catalog = {
  suppliers: Supplier[];
  pretend: boolean;
  today: string;
};
/** How long after the last change a draft is saved. */
const SAVE_MS = 500;
const DEFAULT_DAYS = 28;

export function drawDraft(
  page: Page,
  screen: HTMLElement,
  catalog: Catalog,
  order: Shown | undefined,
  send: (order: Shown, button: HTMLButtonElement) => void,
) {
  const lang = page.lang();
  let saved = order;
  const locked = !page.mayEdit || (order?.unsure ?? false);
  const draft = {
    supplier: order?.supplier.id ?? catalog.suppliers[0]!.id,
    wanted:
      order?.wanted ??
      new Date(Date.parse(catalog.today) + DEFAULT_DAYS * 86_400_000)
        .toISOString()
        .slice(0, 10),
    note: order?.note ?? "",
    lines: (order?.lines ?? []).map(({ product, units }) => ({
      product,
      units,
    })),
  };
  const supplier = () =>
    catalog.suppliers.find((each) => each.id === draft.supplier)!;
  const product = (id: string): Product =>
    supplier().products.find((each) => each.id === id)!;
  const whole = (units: number) => Number.isInteger(units) && units > 0;
  const total = () =>
    decimal(
      draft.lines.reduce(
        (sum, line) =>
          sum +
          (whole(line.units)
            ? cents(product(line.product).price) * BigInt(line.units)
            : 0n),
        0n,
      ),
    );
  const units = () =>
    draft.lines.reduce(
      (sum, line) => sum + (whole(line.units) ? line.units : 0),
      0,
    );
  const currency = order?.currency ?? CURRENCY;

  const badge = el("span", { class: "mb-status", role: "status" });
  const button = el("button", { type: "button", class: "mb-button primary" });
  const sum = el("p", { class: "bar-sum" });
  const totals = el("div", {});
  const rows = el("ul", { "aria-label": "Products" });
  const add = el("select", { class: "add", "aria-label": "Add a product" });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<unknown> = Promise.resolve();
  let dirty = false;

  /** One save at a time, each with the draft as it is then. */
  function save() {
    clearTimeout(timer);
    timer = undefined;
    saving = saving.then(async () => {
      if (!dirty || !draft.lines.every((line) => whole(line.units))) return;
      dirty = false;
      try {
        const answer = await page.ask<{ order: Shown }>(
          saved ? `/api/orders/${saved.id}` : "/api/orders",
          {
            method: saved ? "PUT" : "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(draft),
          },
        );
        const first = saved === undefined;
        saved = answer.order;
        if (first) void page.mb.path(`/orders/${saved.id}`);
        if (!dirty) {
          badge.textContent = "Draft saved";
          page.say("");
          void page.mb.unsaved(false);
        }
      } catch (error) {
        dirty = true;
        badge.textContent = "Not saved";
        page.say(page.words(error));
      }
      summed();
    });
    return saving;
  }
  function changed() {
    // An order starts to be kept with its first product.
    if (!saved && draft.lines.length === 0) return;
    dirty = true;
    badge.textContent = "Saving";
    void page.mb.unsaved(true);
    clearTimeout(timer);
    timer = setTimeout(() => void save(), SAVE_MS);
    summed();
  }
  function summed() {
    totals.replaceChildren(totalBox(lang, units(), total(), currency));
    sum.replaceChildren(
      `${amount(lang, total())} ${currency}`,
      el(
        "span",
        { class: "quiet small" },
        `${String(units())} units, excl. VAT`,
      ),
    );
    button.textContent = `Send to ${supplier().name}`;
    button.disabled =
      !page.mayEdit ||
      draft.lines.length === 0 ||
      !draft.lines.every((line) => whole(line.units));
  }

  function lines() {
    rows.replaceChildren(
      ...draft.lines.map((line) => {
        const { name, price } = product(line.product);
        const money = el("span", { class: "money" });
        const narrow = el("span", { class: "narrow-money" });
        const show = () => {
          const value = whole(line.units)
            ? amount(lang, decimal(cents(price) * BigInt(line.units)))
            : "-";
          money.textContent = value;
          narrow.replaceChildren(
            el("span", { class: "quiet" }, `at ${amount(lang, price)}`),
            ` ${value} ${currency}`,
          );
        };
        const input = el("input", {
          class: "units",
          type: "number",
          inputmode: "numeric",
          min: "1",
          step: "1",
          value: String(line.units),
          "aria-label": `Units of ${name}`,
        });
        input.disabled = locked;
        input.addEventListener("input", () => {
          line.units = input.valueAsNumber;
          show();
          changed();
        });
        const remove = el(
          "button",
          { type: "button", class: "remove", "aria-label": `Remove ${name}` },
          "\u00d7",
        );
        remove.disabled = locked;
        remove.addEventListener("click", () => {
          draft.lines.splice(draft.lines.indexOf(line), 1);
          lines();
          changed();
        });
        show();
        return el(
          "li",
          { class: "line" },
          el(
            "span",
            { class: "product" },
            el("b", {}, name),
            el("span", { class: "stock", "data-stock": name }),
          ),
          input,
          el("span", { class: "price" }, amount(lang, price)),
          money,
          remove,
          narrow,
        );
      }),
    );
    add.replaceChildren(
      el("option", { value: "" }, `Add a product from ${supplier().name}`),
      ...supplier()
        .products.filter(
          ({ id }) => !draft.lines.some((line) => line.product === id),
        )
        .map(({ id, name, price }) =>
          el(
            "option",
            { value: id },
            `${name}, ${amount(lang, price)} ${currency}`,
          ),
        ),
    );
    add.disabled = locked;
    summed();
    page.stock(rows);
  }
  add.addEventListener("change", () => {
    if (add.value === "") return;
    draft.lines.push({ product: add.value, units: 1 });
    lines();
    changed();
  });

  const select = el(
    "select",
    { id: "supplier" },
    ...catalog.suppliers.map(({ id, name }) =>
      el("option", { value: id }, name),
    ),
  );
  select.value = draft.supplier;
  select.disabled = locked;
  select.addEventListener("change", () => {
    // Each supplier has its own list, so the lines start again.
    draft.supplier = select.value;
    draft.lines = [];
    lines();
    changed();
  });
  const wanted = el("input", {
    id: "wanted",
    type: "date",
    value: draft.wanted,
  });
  wanted.disabled = locked;
  wanted.addEventListener("change", () => {
    draft.wanted = wanted.value;
    changed();
  });
  const note = el(
    "textarea",
    { id: "note", maxlength: "500", placeholder: "Optional", rows: "3" },
    draft.note,
  );
  note.disabled = locked;
  note.addEventListener("input", () => {
    draft.note = note.value;
    changed();
  });
  button.addEventListener("click", () => {
    // Saved already, as a rule: a change is saved when its field is left.
    void (async () => {
      if (dirty) await save();
      else await saving;
      if (!dirty && saved) send(saved, button);
    })();
  });
  for (const field of [select, wanted, note, rows])
    field.addEventListener("focusout", () => void save());

  badge.textContent = order ? "Draft saved" : "";
  const field = (id: string, label: string, input: HTMLElement) =>
    el("div", { class: "field" }, el("label", { for: id }, label), input);
  screen.replaceChildren(
    back(page),
    el(
      "header",
      { class: "head" },
      el("h1", {}, "New order"),
      badge,
      el("div", { class: "actions" }, sum, button),
    ),
    order?.unsure
      ? el(
          "p",
          { class: "mb-notice" },
          `It is not known whether ${order.supplier.name} got this order. Send it again: it will not be ordered twice.`,
        )
      : order?.problem
        ? el(
            "p",
            { class: "mb-notice" },
            `${order.supplier.name}: ${order.problem}`,
          )
        : "",
    el(
      "div",
      { class: "two barred" },
      el(
        "div",
        {},
        el(
          "div",
          { class: "fields" },
          field("supplier", "Supplier", select),
          field("wanted", "Wanted by", wanted),
        ),
        el(
          "div",
          { class: "sheet lines editable" },
          el(
            "div",
            { class: "columns", "aria-hidden": "true" },
            ...["Product", "Units", "Price", "Total", ""].map((name) =>
              el("span", {}, name),
            ),
          ),
          rows,
          add,
        ),
      ),
      el(
        "div",
        { class: "side" },
        totals,
        el(
          "section",
          { class: "mb-card" },
          field("note", "Note to the supplier", note),
        ),
        catalog.pretend &&
          el(
            "p",
            { class: "quiet small" },
            "A pretend supplier for trying this out. Nothing real is ordered.",
          ),
      ),
    ),
  );
  lines();
  /** Saves what is left when the person goes to another screen. */
  return () => (dirty ? save() : saving);
}
