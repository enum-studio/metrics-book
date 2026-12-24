/** One sent order: its lines, its total, what has happened and Receive order. */
import {
  amount,
  back,
  el,
  history,
  pill,
  totalBox,
  type Page,
} from "./page-dom.ts";
import type { Shown } from "./orders.ts";

export function drawOrder(
  page: Page,
  screen: HTMLElement,
  order: Shown,
  /** Left out where the reader is offered no such action. */
  receive: ((button: HTMLButtonElement) => void) | undefined,
) {
  const lang = page.lang();
  const button = el(
    "button",
    { type: "button", class: "mb-button primary" },
    "Receive order",
  );
  button.addEventListener("click", () => receive?.(button));
  const may =
    receive && page.mayEdit && !order.read_only && order.state !== "received";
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
          history(lang, order),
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
