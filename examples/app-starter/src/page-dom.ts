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

/** The status as a chip of the kit: late in the worse colour. */
export function pill(order: Pick<Shown, "state" | "late">) {
  const [text, status] =
    order.late > 0
      ? [`${counted(order.late, "day")} late`, "worse"]
      : [WORDS[order.state], order.state === "on_its_way" ? "better" : ""];
  return el("span", { class: "mb-status", "data-status": status }, text);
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
