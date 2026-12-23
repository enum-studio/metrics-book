import { CallRefused, connect, type Theme } from "@metrics-book/app/browser";
import type { Order } from "./app.ts";

const script = document.querySelector<HTMLScriptElement>("script[data-stack]");
// First, before anything is awaited: Metrics Book waits for this hello.
const mb = connect({ stack: script?.dataset.stack ?? "" });

const list = document.querySelector<HTMLUListElement>("#orders")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const again = document.querySelector<HTMLButtonElement>("#again")!;
const root = document.documentElement;
/** The permissions in the words of the app's file, which the person can ask for. */
let labels: Readonly<Record<string, string>> = {};

function showTheme(theme: Theme) {
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
}
mb.on("theme", showTheme);
// A role can be given or taken while the page is open.
mb.on("permissions", () => void load());

again.addEventListener("click", () => {
  status.textContent = "Reading the orders.";
  void load();
});

const NO_ANSWER = "The orders are not answering. Try again.";

/** The server's refusal, as one sentence for the person. */
class Refusal extends Error {
  /** The permission the person lacks, when that is why. */
  readonly permission: string | undefined;
  constructor({
    message,
    permission,
  }: {
    message?: string;
    permission?: string;
  }) {
    super(
      permission === undefined
        ? (message ?? NO_ANSWER)
        : `You can't do this. Ask an administrator for: ${labels[permission] ?? permission}.`,
    );
    this.permission = permission;
  }
}
/** The answer, or an error a person can read. */
async function ask<T>(path: string, init?: RequestInit): Promise<T> {
  const answer = await mb.fetch(path, init);
  // A server in front of this one may answer a failure with a page.
  if (!answer.ok)
    throw new Refusal((await answer.json().catch(() => ({}))) as Refusal);
  return (await answer.json()) as T;
}
/** A refusal's own words. A browser's, such as "Failed to fetch", help nobody. */
const words = (error: unknown) =>
  error instanceof Refusal || error instanceof CallRefused
    ? error.message
    : NO_ANSWER;

/** Text only: `textContent` draws what an order holds and never runs it. */
function element(tag: string, text: string, className = "") {
  const made = document.createElement(tag);
  made.textContent = text;
  made.className = className;
  return made;
}

function drawn(order: Order, mayEdit: boolean) {
  const row = element("li", "", "order");
  const units = new Intl.NumberFormat(root.lang).format(order.units);
  const day = new Intl.DateTimeFormat(root.lang, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(order.expected));
  row.append(
    element("h2", order.product),
    element("p", order.supplier),
    element("p", `${units} units`, "units"),
    element("p", order.received ? "Received" : `Expected ${day}`),
  );
  if (mayEdit && !order.received) {
    const button = element("button", "Mark as received") as HTMLButtonElement;
    button.type = "button";
    button.setAttribute("aria-label", `Mark ${order.product} as received`);
    button.addEventListener("click", () => {
      button.disabled = true;
      ask(`/api/orders/${String(order.id)}/received`, { method: "POST" })
        .then(() => mb.notice(`${order.product} is received`))
        .then(
          () => load(),
          // Read again first: the list may be why it was refused.
          (error: unknown) =>
            load().then(() => {
              button.disabled = false;
              status.textContent = words(error);
            }),
        );
    });
    row.append(button);
  }
  return row;
}

async function load() {
  again.hidden = true;
  try {
    // `can` hides the button. The server refuses the click all the same.
    const [{ orders }, mayEdit] = await Promise.all([
      ask<{ orders: Order[] }>("/api/orders"),
      mb.can("edit_orders"),
    ]);
    list.replaceChildren(...orders.map((order) => drawn(order, mayEdit)));
    list.hidden = false;
    status.textContent = orders.length === 0 ? "No orders yet." : "";
  } catch (error) {
    // The orders read before stay on the screen, unless the person may no
    // longer see them.
    if (error instanceof Refusal && error.permission !== undefined)
      list.hidden = true;
    else again.hidden = false;
    status.textContent = words(error);
  }
}

mb.ready.then(
  (opened) => {
    labels = opened.labels;
    showTheme(opened.theme);
    root.lang = opened.language;
    void load();
  },
  (error: unknown) => {
    status.textContent = words(error);
  },
);
