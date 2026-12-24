import { CallRefused, connect, type Theme } from "@metrics-book/app/browser";
import type { Order } from "./app.ts";

const script = document.querySelector<HTMLScriptElement>("script[data-stack]");
// First, before anything is awaited: Metrics Book waits for this hello.
const mb = connect({ stack: script?.dataset.stack ?? "" });

const list = document.querySelector<HTMLUListElement>("#orders")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const again = document.querySelector<HTMLButtonElement>("#again")!;
const numbers = document.querySelector<HTMLElement>("#numbers")!;
const figures = document.querySelector<HTMLDListElement>("#figures")!;
const note = document.querySelector<HTMLParagraphElement>("#note")!;
const root = document.documentElement;
/** The action of the project that calls this app's `receive_order` operation. */
const RECEIVE = "app_starter_receive_order";
/** How often, and how long, the page asks where a send stands. */
const FOLLOW_MS = 6000;
const FOLLOW_TIMES = 20;
/** The read of the project's numbers, as `reads` in the app's file names it. */
const READ = "sales";
/** The permissions in the words of the app's file, which the person can ask for. */
let labels: Readonly<Record<string, string>> = {};

function showTheme(theme: Theme) {
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
}
mb.on("theme", showTheme);
// A role can be given or taken while the page is open.
mb.on("permissions", () => void show());

again.addEventListener("click", () => {
  status.textContent = "Reading the orders.";
  void show();
});

const NO_ANSWER = "The orders are not answering. Try again.";

/** The server's refusal, as one sentence for the person. */
class Refusal extends Error {
  /** The permission the person lacks, when that is why. */
  readonly permission: string | undefined;
  constructor(
    { message, permission }: { message?: string; permission?: string },
    /** Metrics Book has said what to ask for, so the screen does not. */
    said = false,
  ) {
    super(
      permission === undefined
        ? (message ?? NO_ANSWER)
        : said
          ? "You can't do this."
          : `You can't do this. Ask an administrator for: ${labels[permission] ?? permission}.`,
    );
    this.permission = permission;
  }
}
/** The answer, or an error a person can read. */
async function ask<T>(path: string, init?: RequestInit): Promise<T> {
  const answer = await mb.fetch(path, init);
  // A server in front of this one may answer a failure with a page.
  if (!answer.ok) {
    const refused = (await answer.json().catch(() => ({}))) as Refusal;
    // Metrics Book says it, in the words of the app's file. A view cannot ask.
    const said =
      refused.permission !== undefined &&
      (await mb.missing(refused.permission).then(
        () => true,
        () => false,
      ));
    throw new Refusal(refused, said);
  }
  return (await answer.json()) as T;
}
/** A refusal's own words. A browser's, such as "Failed to fetch", help nobody. */
const words = (error: unknown) =>
  error instanceof Refusal || error instanceof CallRefused
    ? error.message
    : NO_ANSWER;

/** A day, as this person writes it. */
const dated = (day: string) =>
  new Intl.DateTimeFormat(root.lang, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(day));

/** Text only: `textContent` draws what an order holds and never runs it. */
function element(tag: string, text: string, className = "") {
  const made = document.createElement(tag);
  made.textContent = text;
  made.className = className;
  return made;
}

/** Where a send ends up, asked every few seconds for two minutes. */
async function followed(id: string) {
  for (let asked = 0; asked < FOLLOW_TIMES; asked += 1) {
    await new Promise((resolve) => setTimeout(resolve, FOLLOW_MS));
    // The send is queued: a failed ask says nothing of it, so ask again.
    const sent = await mb.sent(id).catch(() => undefined);
    if (sent && sent.status !== "pending" && sent.status !== "sending")
      return sent.status;
  }
  return "unknown";
}

function drawn(order: Order, mayEdit: boolean) {
  const row = element("li", "", "order");
  const units = new Intl.NumberFormat(root.lang).format(order.units);
  const day = dated(order.expected);
  row.append(
    element("h2", order.product),
    element("p", order.supplier),
    element("p", `${units} units`, "units"),
    element("p", order.received ? "Received" : `Expected ${day}`),
  );
  if (mayEdit && !order.received) {
    const button = element("button", "Receive order") as HTMLButtonElement;
    button.type = "button";
    button.setAttribute("aria-label", `Receive order: ${order.product}`);
    button.addEventListener("click", () => {
      button.disabled = true;
      // Metrics Book shows the person its own dialog, checks their right and
      // calls this app's server. The page only says which order.
      mb.action(RECEIVE, { key: String(order.id) })
        .then((ran) => (ran.id === undefined ? ran.status : followed(ran.id)))
        .then(async (came) => {
          // Read again first: the list may be why it failed.
          await load();
          if (came === "done") return mb.notice(`${order.product} is received`);
          button.disabled = false;
          status.textContent =
            came === "failed"
              ? `${order.product} was not received. Sent in Metrics Book says why.`
              : `It is not known yet whether ${order.product} is received. Look under Sent in Metrics Book before you try again.`;
        })
        .catch(async (error: unknown) => {
          await load();
          button.disabled = false;
          // Closing the dialog is the person's own answer.
          if (!(error instanceof CallRefused && error.code === "cancelled"))
            status.textContent = words(error);
        });
    });
    row.append(button);
  }
  return row;
}

/**
 * The project's own figures, with this person's rows and masks. The app sends
 * no query: its file names the metrics, and Metrics Book answers them.
 */
async function loadNumbers() {
  try {
    const answer = await mb.read(READ, { period: "last_30_days" });
    // A read without `rows` answers one row.
    const [row] = answer.rows;
    figures.replaceChildren(
      ...answer.columns.map(({ name, label }) => {
        const figure = element("div", "");
        const value = element("dd", row?.[name]?.short ?? "");
        value.title = row?.[name]?.full ?? "";
        figure.append(element("dt", label), value);
        return figure;
      }),
    );
    const days = answer.period
      ? [`${dated(answer.period.from)} to ${dated(answer.period.to)}.`]
      : [];
    note.textContent = [
      ...days,
      ...answer.withheld.map(({ message }) => message),
    ].join(" ");
  } catch (error) {
    // No such read for this person: the screen has the app's own alone.
    if (error instanceof CallRefused && error.code === "app_read_not_found")
      return;
    figures.replaceChildren();
    note.textContent = words(error);
  }
  numbers.hidden = false;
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

/** On a page of the project this is a view (`views` in the app's file). */
const inView = location.pathname.startsWith("/views/");

/** What is still on its way, for the page's product where it names one. */
async function loadView() {
  again.hidden = true;
  try {
    const { orders } = await ask<{ orders: Order[] }>(
      `/view-data/open_orders${location.search}`,
    );
    list.replaceChildren(...orders.map((order) => drawn(order, false)));
    list.hidden = false;
    status.textContent = orders.length === 0 ? "Nothing is on its way." : "";
  } catch (error) {
    again.hidden = false;
    status.textContent = words(error);
  }
  // The block as high as what is drawn, within what a view may ask.
  const drawnHeight = Math.ceil(document.body.getBoundingClientRect().height);
  await mb.height(Math.min(800, Math.max(60, drawnHeight)));
}

/** Each half reads and fails on its own, so one never holds the other back. */
const show = () => (inView ? loadView() : Promise.all([load(), loadNumbers()]));

mb.ready.then(
  (opened) => {
    labels = opened.labels;
    showTheme(opened.theme);
    root.lang = opened.language;
    void show();
  },
  (error: unknown) => {
    status.textContent = words(error);
  },
);
