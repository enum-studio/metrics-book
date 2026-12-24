/** The orders: open, received or all of them, the late ones first. */
import {
  amount,
  counted,
  day,
  el,
  link,
  pill,
  PRETEND,
  type Page,
} from "./page-dom.ts";
import type { Shown } from "./orders.ts";

const TABS = ["Open", "Received", "All"] as const;
let tab: (typeof TABS)[number] = "Open";

const open = (order: Shown) => order.state !== "received";

/** For a guest of an open demo: whether the supplier is pretend, and why no order can be started. */
export type Guest = { pretend: boolean; full?: string };

export function drawList(
  page: Page,
  screen: HTMLElement,
  orders: Shown[],
  guest?: Guest,
) {
  const lang = page.lang();
  const rows = orders.filter(
    (order) => tab === "All" || (tab === "Open") === open(order),
  );
  const tabs = el(
    "div",
    { class: "mb-segmented tabs", role: "group", "aria-label": "Which orders" },
    ...TABS.map((name) => {
      const button = el(
        "button",
        { type: "button", "aria-pressed": String(name === tab) },
        name,
        name === "Open" &&
          el("span", { class: "count" }, String(orders.filter(open).length)),
      );
      button.addEventListener("click", () => {
        tab = name;
        drawList(page, screen, orders, guest);
      });
      return button;
    }),
  );
  const row = (order: Shown) => {
    const expected = order.unsure
      ? "Ask supplier"
      : order.expected !== null
        ? day(lang, order.expected)
        : order.state === "draft"
          ? "Not sent"
          : "No date";
    return el(
      "li",
      {},
      link(
        page,
        `/orders/${order.id}`,
        "order",
        el("b", { class: "id" }, order.id),
        el(
          "span",
          { class: "supplier" },
          order.supplier.name,
          el(
            "span",
            { class: "quiet products" },
            ` \u00b7 ${counted(order.lines.length, "product")}`,
          ),
        ),
        el("span", { class: "status" }, pill(order)),
        el(
          "span",
          {
            class:
              order.expected === null && !order.unsure
                ? "expected quiet"
                : "expected",
          },
          expected,
        ),
        el(
          "span",
          { class: "money" },
          `${amount(lang, order.total)} ${order.currency}`,
        ),
        // On a phone the number and the day stand together under the supplier.
        el(
          "span",
          { class: "meta quiet" },
          order.expected === null && !order.unsure
            ? order.id
            : `${order.id} \u00b7 ${expected}`,
        ),
      ),
    );
  };
  const head = el(
    "div",
    { class: "columns", "aria-hidden": "true" },
    ...["Order", "Supplier", "Status", "Expected", "Total excl. VAT"].map(
      (name) => el("span", {}, name),
    ),
  );
  const add = el(
    "button",
    { type: "button", class: "mb-button primary" },
    "New order",
  );
  add.addEventListener("click", () => {
    if (guest?.full) page.say(guest.full);
    else page.go("/orders/new");
  });
  screen.replaceChildren(
    // Metrics Book writes the app's name over the app, so nobody sees it twice.
    el("h1", { class: "unseen" }, "Orders"),
    guest?.pretend ? el("p", { class: "quiet pretend" }, PRETEND) : "",
    el("div", { class: "head" }, tabs, page.mayEdit && add),
    rows.length === 0
      ? el("p", { class: "quiet" }, "No orders here.")
      : el(
          "div",
          { class: "sheet list" },
          head,
          el("ul", { "aria-label": "Orders" }, ...rows.map(row)),
        ),
  );
}
