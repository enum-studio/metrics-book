/** What the screens share: elements, amounts, dates and the status words. */
import type { MetricsBook } from "@metrics-book/app/browser";
import type { Shown } from "./orders.ts";

/** What a screen may ask of the page around it. */
export type Page = {
  mb: MetricsBook;
  ask: <T>(path: string, init?: RequestInit) => Promise<T>;
  go: (path: string) => void;
  /** A sentence under the screen's head. An empty one takes it away. */
  say: (text: string) => void;
  words: (error: unknown) => string;
  /** Fills each `[data-stock]` with what your project has on hand. */
  stock: (within: ParentNode) => void;
  mayEdit: boolean;
  lang: () => string;
  /** Whether a save was refused because the order was changed meanwhile. */
  changed: (error: unknown) => boolean;
  /** Reads an order again and draws it, with a sentence above it. */
  redraw: (id: string, text: string) => void;
  /** Whether the server knows no such order, or not as this reader's. */
  missing: (error: unknown) => boolean;
  /** Reads the list again and says why a guest's draft is not in it. */
  ended: (id: string) => void;
};

type Child = Node | string | false | null | undefined;

/** Text only: a string is appended as text and never read as HTML. */
export function el<Name extends keyof HTMLElementTagNameMap>(
  name: Name,
  attributes: Readonly<Record<string, string>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[Name] {
  const made = document.createElement(name);
  for (const [key, value] of Object.entries(attributes))
    made.setAttribute(key, value);
  made.append(...children.filter((child): child is Node | string => !!child));
  return made;
}

/** A link to a screen of the app, followed without loading the page again. */
export function link(
  page: Page,
  path: string,
  className: string,
  ...children: Child[]
) {
  const made = el("a", { href: path, class: className }, ...children);
  made.addEventListener("click", (event) => {
    event.preventDefault();
    page.go(path);
  });
  return made;
}

/** "8,450" or "870.50": the text is formatted as it is, never as a float. */
export const amount = (lang: string, value: string) =>
  new Intl.NumberFormat(lang, {
    minimumFractionDigits: 2,
    trailingZeroDisplay: "stripIfInteger",
  }).format(value as `${number}`);

export const day = (lang: string, value: string) =>
  new Intl.DateTimeFormat(lang, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(value));

export const moment = (lang: string, value: string) =>
  new Intl.DateTimeFormat(lang, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));

export const counted = (count: number, one: string) =>
  `${String(count)} ${one}${count === 1 ? "" : "s"}`;

const WORDS = {
  draft: "Draft",
  sent: "Sent",
  confirmed: "Confirmed",
  on_its_way: "On its way",
  received: "Received",
} as const;

/** The status as a chip of the kit: late and not certain in the worse colour. */
export function pill(
  order: Pick<Shown, "state" | "late" | "unsure" | "sending">,
) {
  const [text, status] = order.sending
    ? ["Sending", ""]
    : order.unsure
      ? ["Not certain", "worse"]
      : order.late > 0
        ? [`${counted(order.late, "day")} late`, "worse"]
        : [WORDS[order.state], order.state === "on_its_way" ? "better" : ""];
  return el("span", { class: "mb-status", "data-status": status }, text);
}

export const PRETEND = "Pretend supplier. Nothing real is ordered.";

const HAPPENED = {
  sent: "Sent",
  confirmed: "Confirmed",
  left: "Left the supplier",
  received: "Received",
} as const;

function happened({ what, by }: Shown["events"][number]) {
  if (what === "had_it" || what === "had_not") {
    const found = what === "had_it" ? "has it" : "does not have it";
    return `${by ?? "Somebody"} asked the supplier, who ${found}`;
  }
  return by ? `${HAPPENED[what]} by ${by}` : HAPPENED[what];
}

/** What has happened to an order, and the day that is still to come. */
export function history(lang: string, order: Shown) {
  const event = (name: string, when: string, className = "") =>
    el(
      "li",
      { class: className },
      name,
      el("span", { class: "quiet small" }, when),
    );
  return el(
    "ol",
    { class: "history" },
    ...order.events.map((each) => event(happened(each), moment(lang, each.at))),
    order.state !== "draft" &&
      order.state !== "received" &&
      order.expected !== null &&
      event("Expected", day(lang, order.expected), "to-come"),
  );
}

export const back = (page: Page) =>
  link(page, "/orders", "back", "\u2039 Orders");

export function totalBox(
  lang: string,
  units: number,
  total: string,
  currency: string,
) {
  const money = `${amount(lang, total)} ${currency}`;
  const row = (name: string, value: string, className = "sum-row") =>
    el("p", { class: className }, el("span", {}, name), el("span", {}, value));
  return el(
    "section",
    { class: "mb-card total" },
    el("h2", {}, "Total"),
    row(counted(units, "unit"), money),
    row("Delivery", "Free"),
    row("Excl. VAT", money, "sum-row grand"),
  );
}
