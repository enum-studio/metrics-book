/** One sent order: its lines, its total, what has happened and Receive order. */
import {
  amount,
  back,
  day,
  el,
  moment,
  pill,
  totalBox,
  type Page,
} from "./page-dom.ts";
import type { Shown } from "./orders.ts";

const HAPPENED = {
  sent: "Sent",
  confirmed: "Confirmed",
  left: "Left the supplier",
  received: "Received",
} as const;

export function drawOrder(
  page: Page,
  screen: HTMLElement,
  order: Shown,
  receive: (button: HTMLButtonElement) => void,
) {
  const lang = page.lang();
  const button = el(
    "button",
    { type: "button", class: "mb-button primary" },
    "Receive order",
  );
  button.addEventListener("click", () => receive(button));
  const may = page.mayEdit && order.state !== "received";
  const line = (each: Shown["lines"][number]) =>
    el(
      "li",
      { class: "line" },
      el(
        "span",
        { class: "product" },
        el("b", {}, each.name),
        el("span", { class: "stock", "data-stock": each.name }),
      ),
      el("span", { class: "units" }, String(each.units)),
      el("span", { class: "price" }, amount(lang, each.price)),
      el("span", { class: "money" }, amount(lang, each.total)),
      el(
        "span",
        { class: "at quiet" },
        `${String(each.units)} at ${amount(lang, each.price)}`,
      ),
      el(
        "span",
        { class: "narrow-money" },
        `${amount(lang, each.total)} ${order.currency}`,
      ),
    );
  const event = (name: string, when: string, className = "") =>
    el(
      "li",
      { class: className },
      name,
      el("span", { class: "quiet small" }, when),
    );
  const history = el(
    "ol",
    { class: "history" },
    ...order.events.map(({ what, at, by }) =>
      event(
        by ? `${HAPPENED[what]} by ${by}` : HAPPENED[what],
        moment(lang, at),
      ),
    ),
    order.state !== "received" &&
      order.expected !== null &&
      event("Expected", day(lang, order.expected), "to-come"),
  );
  screen.replaceChildren(
    back(page),
    el(
      "header",
      { class: "head" },
      el("h1", {}, order.id),
      pill(order),
      may && el("div", { class: "actions" }, button),
    ),
    el(
      "div",
      { class: may ? "two barred" : "two" },
      el(
        "div",
        { class: "sheet lines" },
        el(
          "div",
          { class: "columns", "aria-hidden": "true" },
          ...["Product", "Units", "Price", "Total"].map((name) =>
            el("span", {}, name),
          ),
        ),
        el("ul", { "aria-label": "Products" }, ...order.lines.map(line)),
      ),
      el(
        "div",
        { class: "side" },
        totalBox(lang, order.units, order.total, order.currency),
        el(
          "section",
          { class: "mb-card" },
          el("h2", {}, order.supplier.name),
          history,
        ),
        order.note !== "" &&
          el(
            "section",
            { class: "mb-card" },
            el("h2", {}, "Note"),
            el("p", {}, order.note),
          ),
      ),
    ),
  );
  page.stock(screen);
}
