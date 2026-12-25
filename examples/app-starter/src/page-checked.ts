/**
 * Where nobody can tell whether the supplier got an order: the person asks them
 * and says here what they found, so a locked order does not stay locked.
 */
import { el, moment, type Page } from "./page-dom.ts";
import type { Shown } from "./orders.ts";

export function checkedBox(page: Page, order: Shown) {
  const number = el("input", {
    id: "their-number",
    type: "text",
    maxlength: "40",
    autocomplete: "off",
  });
  const button = (text: string) =>
    el("button", { type: "button", class: "mb-button" }, text);
  const has = button("It has the order");
  const hasNot = button("It does not have it");
  async function say(said: { has: boolean; number?: string }) {
    has.disabled = hasNot.disabled = true;
    try {
      await page.ask(`/api/orders/${order.id}/checked`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...said, version: order.version }),
      });
      page.redraw(order.id, "");
    } catch (error) {
      // Sent again since: what they found out is not of that send.
      if (page.changed(error))
        return page.redraw(
          order.id,
          `${page.words(error)} Ask the supplier again.`,
        );
      has.disabled = hasNot.disabled = false;
      page.say(page.words(error));
    }
  }
  has.addEventListener("click", () => {
    void say({ has: true, number: number.value });
  });
  hasNot.addEventListener("click", () => void say({ has: false }));
  return el(
    "section",
    { class: "mb-card checked" },
    el("h2", {}, "I checked with the supplier"),
    order.tried !== null &&
      el(
        "p",
        { class: "quiet small" },
        `Last tried to send: ${moment(page.lang(), order.tried)}`,
      ),
    el(
      "div",
      { class: "field" },
      el("label", { for: "their-number" }, "Their order number"),
      number,
    ),
    has,
    hasNot,
  );
}
