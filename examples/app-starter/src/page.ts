import { connect } from "@metrics-book/app/browser";
import type { Order } from "./app.ts";

const script = document.querySelector<HTMLScriptElement>("script[data-stack]");
// First, before anything is awaited: Metrics Book waits for this hello.
const mb = connect({ stack: script?.dataset.stack ?? "" });

const list = document.querySelector<HTMLUListElement>("#orders")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const root = document.documentElement;

function showTheme(theme: string) {
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
}
mb.on("theme", showTheme);
// A role can be given or taken while the page is open.
mb.on("permissions", () => void load());

/** The answer, or an error a person can read. */
async function ask<T>(path: string, init?: RequestInit): Promise<T> {
  const answer = await mb.fetch(path, init);
  const body = (await answer.json()) as T & { message?: string };
  if (!answer.ok)
    throw new Error(body.message ?? "The orders are not answering. Try again.");
  return body;
}
const words = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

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
              status.textContent = words(error);
            }),
        );
    });
    row.append(button);
  }
  return row;
}

async function load() {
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
    list.hidden = true;
    status.textContent = words(error);
  }
}

mb.ready.then(
  ({ theme, language }) => {
    showTheme(theme);
    root.lang = language;
    void load();
  },
  (error: unknown) => {
    status.textContent = words(error);
  },
);
