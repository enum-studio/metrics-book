/** The page: what it asks of Metrics Book and of this server, and which screen it draws. */
import { CallRefused, connect, type Theme } from "@metrics-book/app/browser";
import { day, el, type Page } from "./page-dom.ts";
import { drawDraft, type Catalog } from "./page-draft.ts";
import { drawList, type Guest } from "./page-list.ts";
import { drawOrder } from "./page-order.ts";
import { sendFields, type Shown } from "./orders.ts";

const script = document.querySelector<HTMLScriptElement>("script[data-stack]");
// First, before anything is awaited: Metrics Book waits for this hello.
const mb = connect({ stack: script?.dataset.stack ?? "" });

const screen = document.querySelector<HTMLElement>("#screen")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const again = document.querySelector<HTMLButtonElement>("#again")!;
const root = document.documentElement;
/** `unseen`: the screen below already shows it, so the line is only read out. */
function tell(text: string, unseen = false) {
  status.classList.toggle("unseen", unseen);
  status.classList.toggle("mb-notice", text !== "" && !unseen);
  status.textContent = text;
  // On a phone the button is at the bottom and the line above the first field.
  if (text && !unseen) status.scrollIntoView({ block: "nearest" });
}
/** The actions of the project that call this app's two operations. */
const RECEIVE = "app_starter_receive_order";
const SEND = "app_starter_send_order";
/** How often, and how long, the page asks where a send stands. */
const FOLLOW_MS = 2000;
const FOLLOW_TIMES = 60;
/** How often an open screen asks where its orders are. */
const WATCH_MS = 5000;
/**
 * The read of the project's numbers, as `reads` in the app's file names it. Its
 * rows are product names, its first metric units on hand and its second the
 * weeks they last.
 */
const READ = "stock";
const LOW_DAYS = 14;
/** The permissions in the words of the app's file, which the person can ask for. */
let labels: Readonly<Record<string, string>> = {};

function showTheme(theme: Theme) {
  root.dataset.theme = theme;
}
mb.on("theme", showTheme);

const NO_ANSWER = "The orders are not answering. Try again.";
const ENDED = "That draft is gone. Start a new order.";

/** The server's refusal, as one sentence for the person. */
class Refusal extends Error {
  /** The permission the person lacks, when that is why. */
  readonly permission: string | undefined;
  readonly code: string | undefined;
  constructor(
    {
      message,
      permission,
      error,
    }: { message?: string; permission?: string; error?: string },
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
    this.code = error;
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

type Stock = { text: string; low: boolean };
/** By product: asked once for each screen's products. */
const onHand = new Map<string, Stock | null>();
let noRead = false;

/**
 * "12 on hand, lasts 6 days" under each product, with this person's rows and
 * masks. Without the read in the app's file, or a value, the line stays away.
 */
async function stock(within: ParentNode) {
  const places = [...within.querySelectorAll<HTMLElement>("[data-stock]")];
  const names = [...new Set(places.map((place) => place.dataset.stock!))];
  const asked = names.filter((name) => !onHand.has(name));
  if (asked.length > 0 && !noRead) {
    try {
      const answer = await mb.read(READ, {
        keys: asked,
        period: "last_30_days",
      });
      const key = answer.columns.find((column) => column.kind === "dimension");
      const [units, weeks] = answer.columns.filter(
        (column) => column.kind === "metric",
      );
      for (const row of answer.rows) {
        const name = key && row[key.name]?.value;
        const held = units && row[units.name];
        if (typeof name !== "string" || held?.value == null) continue;
        const cover = weeks && row[weeks.name]?.value;
        const days = cover == null ? undefined : Math.round(Number(cover) * 7);
        onHand.set(name, {
          text: `${held.full} on hand${days === undefined ? "" : `, lasts ${String(days)} days`}`,
          low: days !== undefined && days < LOW_DAYS,
        });
      }
      for (const name of asked) if (!onHand.has(name)) onHand.set(name, null);
    } catch (error) {
      // No such read in the file, or none for this person.
      noRead =
        error instanceof CallRefused && error.code === "app_read_not_found";
    }
  }
  for (const place of places) {
    const found = onHand.get(place.dataset.stock!);
    place.textContent = found?.text ?? "";
    place.classList.toggle("low", found?.low ?? false);
  }
}

const page: Page = {
  mb,
  ask,
  go: (path) => {
    void mb.path(path);
    void show(path);
  },
  say: (text) => {
    tell(text);
  },
  words,
  stock: (within) => void stock(within),
  mayEdit: false,
  lang: () => root.lang || "en",
  changed: (error) => error instanceof Refusal && error.code === "changed",
  redraw: (id, text) => {
    // The person may have left the screen meanwhile.
    if (shown !== `/orders/${id}` && shown !== "/orders/new")
      return void mb.notice(text || `${id} is saved`);
    void draw(`/orders/${id}`).then(() => {
      if (text) tell(text);
    });
  },
  missing: (error) => error instanceof Refusal && error.code === "not_found",
  ended: (id) => {
    if (!["/orders", "/orders/new", `/orders/${id}`].includes(shown))
      return void mb.notice(ENDED);
    void mb.path("/orders");
    void draw("/orders").then(() => {
      tell(ENDED);
    });
  },
};

/** Whether the reader is a guest of an open demo, as this server last said. */
let guest = false;
/** Metrics Book ends a refusal like this when the reader has its reason on the screen. */
const TOLD = "reads why on the screen.";

/** While a guest's order is on its way this screen says so, and nothing on it changes the order. */
function underWay() {
  for (const each of screen.querySelectorAll<HTMLInputElement>(
    "button, input, select, textarea",
  ))
    each.disabled = true;
  const badge = screen.querySelector(".mb-status");
  if (badge) badge.textContent = "Sending";
}

/** Where a send ends up. */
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

/**
 * Metrics Book shows the person its own dialog, checks their right and calls
 * this app's server. The page only says which order.
 */
function act(
  button: HTMLButtonElement,
  action: string,
  order: Shown,
  fields: Record<string, string | number> | undefined,
  said: {
    done: string;
    /** The same on this screen, for a guest: Metrics Book shows them no panel. */
    here?: string;
    failed: () => string;
    unknown: () => string;
  },
) {
  button.disabled = true;
  const path = `/orders/${order.id}`;
  mb.action(action, { key: order.id, ...(fields && { fields }) })
    .then((ran) => {
      if (ran.id === undefined) return ran.status;
      if (guest) underWay();
      return followed(ran.id);
    })
    .then(async (came) => {
      // They went on to another screen meanwhile: it shows where the order is.
      if (guest && shown !== path && shown !== "/orders/new")
        return draw(shown);
      // Read again first: the order may be why it failed.
      await draw(path);
      if (came === "done" && guest && said.here)
        return void tell(said.here, true);
      if (came === "done") return mb.notice(said.done);
      const outcome = came === "failed" ? said.failed() : said.unknown();
      tell(outcome, outcome === `${order.id} was not sent.`);
    })
    .catch(async (error: unknown) => {
      await draw(path);
      // Closing the dialog is the person's own answer.
      if (!(
        error instanceof CallRefused &&
        (error.code === "cancelled" || (guest && error.message.endsWith(TOLD)))
      ))
        tell(words(error));
    });
}
const receive = (order: Shown) => (button: HTMLButtonElement) =>
  act(button, RECEIVE, order, undefined, {
    done: `${order.id} is received`,
    failed: () =>
      `${order.id} was not received. Sent in Metrics Book says why.`,
    unknown: () =>
      `It is not known yet whether ${order.id} is received. Look under Sent in Metrics Book before you try again.`,
  });
/** What is true of a send that failed, from the order as it was read after. */
function notSent({ id, supplier, problem }: Shown) {
  if (read?.id !== id)
    return `It is not known whether ${id} was sent. Look at the order.`;
  if (read.sending) return `${id} is being sent right now.`;
  if (read.unsure)
    return `It is not certain whether ${supplier.name} got ${id}.`;
  if (read.state !== "draft") return `${id} is sent already.`;
  // The supplier's reason is on the order, below. Without a new one the send never
  // came that far, and Metrics Book tells the person why, not this app.
  return read.problem && read.problem !== problem
    ? `${id} was not sent.`
    : `${id} was not sent. Your draft is saved, so you can send it again.${guest ? "" : " Sent in Metrics Book says why it failed."}`;
}
const send = (order: Shown, button: HTMLButtonElement) =>
  // What the person reads and confirms. The server checks it against the draft.
  act(button, SEND, order, sendFields(order), {
    done: `${order.id} is sent to ${order.supplier.name}`,
    here: `Sent to ${order.supplier.name}`,
    failed: () => notSent(order),
    unknown: () =>
      read?.id === order.id && read.state !== "draft"
        ? `${order.id} is sent.`
        : `It is not known whether ${order.id} was sent. Look ${guest ? "at the order" : "under Sent in Metrics Book"}.`,
  });

let shown = location.pathname;
let timer: ReturnType<typeof setTimeout> | undefined;
/** The draw that counts: a slower one that started before it is dropped. */
let turn = 0;
/** The order on the screen, as it was last read. */
let read: Shown | undefined;
/** What the list or the order on the screen was drawn from. */
let drawn = "";
/** Saves the draft on the screen. */
let leave: (() => Promise<unknown>) | undefined;

/** A guest does only what is open to guests, which their list of actions says. */
const offered = async (action: string) =>
  !guest || (await mb.actions()).some(({ name }) => name === action);

/** A sample never moves, so nobody asks after it again and again. */
const moving = (order: Shown) =>
  !order.read_only &&
  (order.sending || order.state === "sent" || order.state === "confirmed");

/** Draws the screen of a path. `quiet` keeps what stands there until it has new. */
async function draw(path: string, quiet = false) {
  shown = path;
  const mine = ++turn;
  clearTimeout(timer);
  await leave?.();
  leave = undefined;
  if (mine !== turn) return;
  read = undefined;
  again.hidden = true;
  if (!quiet) tell("");
  const [, id] = /^\/orders\/(PO-\d+|new)/u.exec(path) ?? [];
  try {
    page.mayEdit = await mb.can("edit_orders");
    let watch: boolean;
    if (id === undefined) {
      const answer = await ask<{ orders: Shown[]; guest?: Guest }>(
        "/api/orders",
      );
      const { orders } = answer;
      if (mine !== turn) return;
      // Drawn again only when something is new, so the keyboard keeps its place.
      if (!quiet || drawn !== JSON.stringify(orders))
        drawList(page, screen, orders, answer.guest);
      drawn = JSON.stringify(orders);
      watch = orders.some(moving);
    } else {
      const answer =
        id === "new"
          ? undefined
          : await ask<{ order: Shown; guest?: true }>(`/api/orders/${id}`);
      const order = answer?.order;
      read = order;
      if (order === undefined || order.state === "draft") {
        const catalog = await ask<Catalog>("/api/catalog");
        ({ guest } = catalog);
        const sends = await offered(SEND);
        if (mine !== turn) return;
        // While it is being sent nothing on it can change, so it is only looked at.
        if (!quiet || drawn !== JSON.stringify(order)) {
          tell("");
          leave = drawDraft(
            page,
            screen,
            catalog,
            order,
            sends ? send : undefined,
          );
        }
        drawn = JSON.stringify(order);
        watch = order?.sending === true;
      } else {
        guest = answer?.guest === true;
        const receives = await offered(RECEIVE);
        if (mine !== turn) return;
        if (!quiet || drawn !== JSON.stringify(order)) {
          // What was said is of the order as it was.
          tell("");
          drawOrder(page, screen, order, receives ? receive(order) : undefined);
        }
        drawn = JSON.stringify(order);
        watch = moving(order);
      }
    }
    // What a supplier says is new shows while the screen is open.
    if (watch) timer = setTimeout(() => void draw(path, true), WATCH_MS);
  } catch (error) {
    if (mine !== turn) return;
    // What was read before stays, unless the person may no longer see it.
    if (error instanceof Refusal && error.permission !== undefined)
      screen.replaceChildren();
    else again.hidden = false;
    tell(words(error));
  }
}

/** On a page of the project this is a view (`views` in the app's file). */
const inView = location.pathname.startsWith("/views/");

/** What is still on its way, for the page's product where it names one. */
async function drawView() {
  again.hidden = true;
  try {
    const { orders } = await ask<{ orders: Shown[] }>(
      `/view-data/open_orders${location.search}`,
    );
    screen.replaceChildren(
      el(
        "ul",
        { class: "view", "aria-label": "Orders on their way" },
        ...orders.map((order) =>
          el(
            "li",
            {},
            el("b", {}, order.supplier.name),
            el(
              "span",
              { class: "quiet" },
              `${order.id} \u00b7 ${String(order.units)} units`,
            ),
            el(
              "span",
              {},
              order.expected
                ? `Expected ${day(page.lang(), order.expected)}`
                : "",
            ),
          ),
        ),
      ),
    );
    status.textContent = orders.length === 0 ? "Nothing is on its way." : "";
  } catch (error) {
    again.hidden = false;
    tell(words(error));
  }
  // The block as high as what is drawn, within what a view may ask.
  const drawnHeight = Math.ceil(document.body.getBoundingClientRect().height);
  await mb.height(Math.min(800, Math.max(60, drawnHeight)));
}

const show = (path: string) => (inView ? drawView() : draw(path));
again.addEventListener("click", () => void show(shown));

mb.ready.then(
  (opened) => {
    labels = opened.labels;
    showTheme(opened.theme);
    root.lang = opened.language;
    mb.on("path", (path) => void show(path));
    // A role can be given or taken while the page is open.
    mb.on("permissions", () => void show(shown));
    void show(opened.path.split("?")[0]!);
  },
  (error: unknown) => {
    tell(words(error));
  },
);
