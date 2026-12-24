/** Values of a row leave for an outside service: only those the person saw, and only theirs to see. */
import { notifyManager, QueryClient } from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import type { LeavingRow } from "../../../api/client";
import { hearReader } from "../../../api/reader";
import { ActionDrawer } from "./action-drawer";
import { limitsQuery } from "./action-limits";
import type { Action } from "./data";
import { inFormat } from "./leaving-row";
import { ACTION } from "./fixtures";

vi.mock("../../../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};

const LIST = {
  ...ACTION,
  name: "list_product",
  label: "List in shop",
  entity: "products.id",
  target: { connection: "shop", handler: "list_product" },
  from_row: ["products.product_name", "products.price"],
  fields: [{ name: "note", type: "text", max: 20 }],
} as unknown as Action;
const REMOVE = { ...LIST, label: "Take out", does: "delete" } as Action;
const LOOK = { ...LIST, label: "Look up", does: "read" } as Action;

const row = (price: string | null, digest: string): LeavingRow => ({
  read_at: "2026-12-24T09:12:00Z",
  digest,
  columns: [
    {
      name: "products.product_name",
      label: "Product name",
      value: "Red mug",
      type: "text",
    },
    { name: "products.price", value: price, type: "number" },
  ],
});
const FIRST = row("1249.50", "one");
const SECOND = row("1399", "two");
const LIMITS = {
  action: "list_product",
  allowed: true,
  limits: [],
  more_rules: false,
  fields: [],
  presses_left: null,
  text: "",
};
const again = (error: string, now?: LeavingRow) => ({
  error,
  message: "No.",
  field: "row_digest",
  value: null,
  rule: null,
  suggestion: "Show it.",
  row: now,
});
const HELD = {
  error: "actions.row_held",
  message: "products.price may not be sent by List in shop for you.",
  field: "from_row",
  value: "products.price",
  rule: "a rule",
  suggestion: "Leave the column out of from_row.",
  columns: [{ name: "products.price", label: "Unit price" }],
};
const TOO_LARGE = {
  ...HELD,
  error: "actions.row_too_large",
  message: "The values are too large.",
  value: null,
  columns: undefined,
};
const PENDING = { status: "pending", send_id: "s1", record: null };

type Answer = [status: number, body: unknown];
const posted: Record<string, unknown>[] = [];
let reads = 0;
/** Each reading and each press takes the next answer; the last one holds. */
function server({
  readings = [[200, { ...LIMITS, row: FIRST }]],
  presses = [[202, PENDING]],
  reader = "person:kim:v1",
}: {
  readings?: Answer[];
  presses?: Answer[];
  reader?: string | null;
} = {}) {
  posted.length = 0;
  reads = 0;
  vi.stubGlobal("fetch", async (request: Request) => {
    const headers = reader === null ? undefined : { "x-answered-for": reader };
    if (request.url.includes("/actions/sends/"))
      return Response.json(
        {
          send_id: "s1",
          status: "failed",
          effect: "none",
          reason: null,
          advice: null,
          requested_at: "2026-12-24T09:12:00Z",
          started_at: null,
          finished_at: "2026-12-24T09:12:02Z",
        },
        { headers },
      );
    if (request.method === "POST")
      posted.push((await request.json()) as Record<string, unknown>);
    const list = request.method === "GET" ? readings : presses;
    const at = request.method === "GET" ? reads++ : posted.length - 1;
    const [status, body] = list[Math.min(at, list.length - 1)] ?? [500, {}];
    return Response.json(body, { status, headers });
  });
}

let root: Root | undefined;
let client = new QueryClient();
const scrolled = vi.fn();
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = scrolled;
});
const close = () => {
  act(() => root?.unmount());
  root = undefined;
};
afterEach(() => {
  close();
  document.body.replaceChildren();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
});
function show(action = LIST) {
  client = new QueryClient();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <QueryClientProvider client={client}>
        <ActionDrawer
          action={action}
          entityKey="P-1"
          close={() => undefined}
          viewer="person:kim"
        />
      </QueryClientProvider>,
    );
  });
}
const place = () =>
  document.querySelector("[data-leaving-row]")?.textContent ?? "";
const said = () => document.body.textContent;
const button = () => {
  const found = document.querySelector<HTMLButtonElement>(
    "dialog button[type=submit]",
  );
  if (!found) throw new Error("No button");
  return found;
};
const press = () =>
  act(async () => {
    button().click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
const until = (holds: () => void) => vi.waitFor(holds, { timeout: 20_000 });
const ready = () =>
  until(() => {
    expect(button().disabled).toBe(false);
  });

it("shows every value with its name before the press, and sends the digest shown once confirmed", async () => {
  server();
  show();
  expect(place()).toContain("Reading the values");
  expect(button().disabled).toBe(true);
  await ready();
  expect(place()).toContain("Also sent from this row");
  expect(place()).toContain("Product nameRed mug");
  // A column with no label by its name, and a number by its digits.
  expect(place()).toContain("Price1,249.5");
  expect(place()).toContain("Read 24 Dec");
  await press();
  expect(posted).toEqual([]);
  expect(button().textContent).toContain("Confirm List in shop");
  expect(place()).toContain("1,249.5");
  expect(scrolled).toHaveBeenCalled();
  await press();
  await until(() => {
    expect(posted).toHaveLength(1);
  });
  expect(posted[0]).toMatchObject({ entity_key: "P-1", row_digest: "one" });
  expect(JSON.stringify(posted[0])).not.toContain("Red mug");
});

it("asks to confirm also where the page's action does not say so", async () => {
  server();
  show({ ...LIST, confirm: undefined });
  await ready();
  await press();
  expect(posted).toEqual([]);
  expect(button().textContent).toContain("Confirm");
});

it.each([
  ["changed since", "actions.row_changed"],
  ["were never confirmed", "actions.row_unconfirmed"],
])("shows the new values and asks again where they %s", async (_, error) => {
  server({
    presses: [
      [409, again(error, SECOND)],
      [202, PENDING],
    ],
  });
  show();
  await ready();
  await press();
  await press();
  await until(() => {
    expect(place()).toContain("1,399");
  });
  // What it was stands beside what it is, and what did not change stands alone.
  expect(place()).toContain("Price1,249.5 to 1,399");
  expect(place()).toContain("Product nameRed mug");
  expect(place().match(/ to /gu)).toHaveLength(1);
  expect(said()).toContain(
    "Price changed since you saw this row, and nothing was sent.",
  );
  // The press that brought them cannot also confirm them.
  expect(button().disabled).toBe(true);
  await ready();
  expect(posted).toHaveLength(1);
  await press();
  await until(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]).toMatchObject({ row_digest: "two" });
  // Nothing was sent by the first, so it is still the same one press.
  expect(posted[1]?.press_id).toBe(posted[0]?.press_id);
});

it("never swaps the values in the background: what is sent is what is on the screen", async () => {
  server({
    readings: [
      [200, { ...LIMITS, row: FIRST }],
      [200, { ...LIMITS, row: SECOND }],
    ],
  });
  show();
  await ready();
  await act(() =>
    client.refetchQueries({ queryKey: ["pages", "action_limits"] }),
  );
  expect(reads).toBe(2);
  expect(place()).toContain("1,249.5");
  await press();
  await press();
  await until(() => {
    expect(posted).toHaveLength(1);
  });
  expect(posted[0]).toMatchObject({ row_digest: "one" });
});

it("reads the row anew for a new try", async () => {
  server({
    readings: [
      [200, { ...LIMITS, row: FIRST }],
      [200, { ...LIMITS, row: SECOND }],
    ],
  });
  show();
  await ready();
  await press();
  await press();
  const retry = () =>
    [...document.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Change and try again",
    );
  await until(() => {
    expect(retry()).toBeDefined();
  });
  await act(async () => {
    retry()?.click();
    await Promise.resolve();
  });
  await until(() => {
    expect(place()).toContain("1,399");
  });
});

it.each<[string, Answer, string]>([
  [
    "is held back from them",
    [403, HELD],
    "This needs the unit price, which is hidden from you.Ask someone who may see it to do it, or ask for access.",
  ],
  [
    "is held back by an api that names no label",
    [403, { ...HELD, columns: undefined }],
    "This needs the price, which is hidden from you.",
  ],
  [
    "is too large",
    [409, TOO_LARGE],
    "This row holds more than can be sent.Ask whoever looks after this action.",
  ],
  [
    "holds what cannot be sent",
    [409, { ...HELD, error: "actions.row_unsendable", message: "A NUL." }],
    "The unit price holds a character that cannot be sent.",
  ],
  [
    "could not be read",
    [503, { error: "unavailable", message: "Try later." }],
    "could not be read, so nothing can be sent",
  ],
  // Never as if nothing left.
  ["is missing from the answer", [200, LIMITS], "nothing can be sent"],
])("says so and sends nothing where the row %s", async (_, reading, words) => {
  server({ readings: [reading] });
  show();
  await until(() => {
    expect(place()).toContain(words);
  });
  // The key of the action's file is for who maintains it.
  expect(said()).not.toContain("from_row");
  expect(button().disabled).toBe(true);
  await press();
  act(() => {
    document
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(posted).toEqual([]);
});

it("says one thing to who may not do it on this row, and sends nothing", async () => {
  server({
    readings: [[200, { ...LIMITS, allowed: false, text: "Not on this row." }]],
  });
  show();
  await until(() => {
    expect(said()).toContain("Not on this row.");
  });
  // No value of the row, nothing to fill in, and no way to send.
  expect(place()).toBe("");
  expect(
    document.querySelector("[name=note]")?.closest("[class~=hidden]"),
  ).not.toBeNull();
  // No button to send with, greyed or not.
  expect(document.querySelector("dialog button[type=submit]")).toBeNull();
  act(() => {
    document
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(posted).toEqual([]);
});

it("takes the values away once a press says that they may not be seen", async () => {
  server({ presses: [[403, HELD]] });
  show();
  await ready();
  await press();
  await press();
  await until(() => {
    expect(place()).toContain("This needs the unit price");
  });
  expect(said()).not.toContain("1,249.5");
  expect(button().disabled).toBe(true);
});

it("deletes only with its own confirmation and the digest, also when the row changed between", async () => {
  server({
    presses: [
      [
        409,
        {
          error: "actions.unconfirmed",
          message: "Take out deletes: P-1.",
          field: "confirm",
          value: "token",
          rule: null,
          suggestion: null,
        },
      ],
      [409, again("actions.row_changed", SECOND)],
      [202, PENDING],
    ],
  });
  show(REMOVE);
  await ready();
  await press();
  await until(() => {
    expect(said()).toContain("Take out deletes: P-1.");
  });
  expect(place()).toContain("1,249.5");
  await ready();
  expect(button().textContent).toBe("Delete");
  await press();
  await until(() => {
    expect(place()).toContain("1,399");
  });
  // Both are said, and both go with the next press.
  expect(said()).toContain("Take out deletes: P-1.");
  await ready();
  await press();
  await until(() => {
    expect(posted).toHaveLength(3);
  });
  expect(posted[0]).not.toHaveProperty("confirm");
  expect(posted[1]).toMatchObject({ confirm: "token", row_digest: "one" });
  expect(posted[2]).toMatchObject({ confirm: "token", row_digest: "two" });
});

it("asks a lookup to confirm too: values of the row leave with it", async () => {
  server();
  show(LOOK);
  await ready();
  await press();
  expect(posted).toEqual([]);
  await press();
  await until(() => {
    expect(posted).toHaveLength(1);
  });
  expect(posted[0]).toMatchObject({ row_digest: "one" });
});

it.each([
  ["another person", "person:robin:v1"],
  ["nobody", null],
])("shows no value that was read for %s", async (_, reader) => {
  server({ reader });
  show();
  await until(() => {
    expect(place()).not.toContain("Reading the values");
  });
  expect(said()).not.toContain("Red mug");
  expect(button().disabled).toBe(true);
});

it("takes the values off the screen once somebody else is signed in", async () => {
  server();
  show();
  await ready();
  act(() => {
    hearReader("person:robin:v1");
  });
  expect(said()).not.toContain("Red mug");
  expect(place()).toContain("Someone else is signed in now.");
  expect(button().disabled).toBe(true);
});

it("holds the values under the person alone, and nowhere once the panel closed", async () => {
  server({ presses: [[409, again("actions.row_changed", SECOND)]] });
  show();
  await ready();
  const key = (viewer: "person:kim" | "person:robin") =>
    limitsQuery("list_product", "P-1", viewer, "t");
  expect(key("person:kim").queryKey).not.toEqual(key("person:robin").queryKey);
  expect((key("person:kim").meta?.keep as () => boolean)()).toBe(false);
  await press();
  await press();
  await until(() => {
    expect(place()).toContain("1,399");
  });
  close();
  await until(() => {
    // The refusal that brought the new values is gone with the panel as well.
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(
      client.getQueryCache().findAll({ queryKey: ["pages", "action_limits"] }),
    ).toEqual([]);
  });
});

/** An action that sends nothing of its row: only what the row is called is shown. */
const HOLD = {
  ...LIST,
  label: "Hold",
  from_row: undefined,
  confirm: true,
} as unknown as Action;
const LONG =
  "Linen trousers with a wide leg, natural and undyed, extra long, from the mill in Ribe";
const called = (text: string | null, digest: string, hidden = false) => ({
  read_at: "2026-12-24T09:12:00Z",
  digest,
  name: { dimension: "products.title", text, hidden },
  columns: [],
});
const title = () => document.querySelector("dialog h2");
/** The line under the title: the key, where the title has the name. */
const under = () => title()?.parentElement?.querySelector("p")?.textContent;

it("heads the panel with the row's name, its key below, and confirms that name", async () => {
  server({ readings: [[200, { ...LIMITS, row: called("Red mug", "one") }]] });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toBe("Hold · Red mug");
  });
  expect(under()).toBe("Number P-1 · Goes to Shop");
  // Nothing of the row leaves, so nothing says so.
  expect(place()).toBe("");
  await press();
  expect(posted).toEqual([]);
  await press();
  await until(() => {
    expect(posted).toHaveLength(1);
  });
  expect(posted[0]).toMatchObject({ entity_key: "P-1", row_digest: "one" });
});

it("says what the key is by the label of its column", async () => {
  const row = called("Red mug", "one");
  server({
    readings: [
      [
        200,
        { ...LIMITS, row: { ...row, name: { ...row.name, key_label: "SKU" } } },
      ],
    ],
  });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toBe("Hold · Red mug");
  });
  expect(under()).toBe("SKU P-1 · Goes to Shop");
  // The key stands by itself, so nothing around it can turn it.
  expect(title()?.parentElement?.querySelector("p bdi")?.textContent).toBe(
    "P-1",
  );
});

it("shows the new name after a rename, and asks again", async () => {
  server({
    readings: [[200, { ...LIMITS, row: called("Red mug", "one") }]],
    presses: [
      [
        409,
        { ...again("actions.row_changed"), row: called("Blue mug", "two") },
      ],
      [202, PENDING],
    ],
  });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toContain("Red mug");
  });
  await press();
  await press();
  await until(() => {
    expect(title()?.textContent).toBe("Hold · Blue mug");
  });
  expect(said()).toContain('is called "Blue mug" now, and nothing was done');
  await ready();
  await press();
  await until(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]).toMatchObject({ row_digest: "two" });
});

it("keeps a name that reads as a key apart from the key", async () => {
  server({
    readings: [[200, { ...LIMITS, row: called("P-2 \u202E(P-3)", "one") }]],
  });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toBe("Hold · P-2 <U+202E>(P-3)");
  });
  expect(under()).toBe("Number P-1 · Goes to Shop");
  expect(title()?.querySelector("bdi")?.textContent).toBe("P-2 <U+202E>(P-3)");
});

it("says that a name is hidden, beside the key alone", async () => {
  server({ readings: [[200, { ...LIMITS, row: called(null, "one", true) }]] });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toBe("Hold · P-1 name hidden from you");
  });
  // The title has the key, so it is not said again.
  expect(under()).toBe("Goes to Shop");
});

it("asks nothing of a row the person may not see", async () => {
  server({
    readings: [
      [404, { error: "action_not_found", message: "It is not there." }],
    ],
  });
  show(HOLD);
  await until(() => {
    expect(said()).toContain("You may not see this row");
  });
  expect(button().disabled).toBe(true);
  await press();
  expect(posted).toEqual([]);
});

it("takes the name off the screen once somebody else is signed in", async () => {
  server({ readings: [[200, { ...LIMITS, row: called("Red mug", "one") }]] });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toContain("Red mug");
  });
  act(() => {
    hearReader("person:robin:v1");
  });
  expect(said()).not.toContain("Red mug");
  expect(said()).toContain("Someone else is signed in now");
  expect(button().disabled).toBe(true);
});

it("breaks no word of a long name", async () => {
  server({ readings: [[200, { ...LIMITS, row: called(LONG, "one") }]] });
  show(HOLD);
  await until(() => {
    expect(title()?.textContent).toContain(LONG);
  });
  expect(title()?.querySelector(".break-all")).toBeNull();
});

it.each([
  ["1249.5", "€#,##0.00", "€1,249.50"],
  ["-1249.5", "#,##0.00", "-1,249.50"],
  ["0.255", "0.0%", "25.5%"],
  // The format would round it, and all of it is sent.
  ["1249.567", "€#,##0.00", "1,249.567"],
  ["1249.5", "€#,##0", "1,249.5"],
  // It would lose its sign, or be a word.
  ["-5", "0;0", "-5"],
  ["5", '[>=3]"High";0', "5"],
])(
  "writes %s as %s does only where all of it stands",
  (value, format, said) => {
    expect(inFormat(value, format, { locale: "en-GB", currency: "EUR" })).toBe(
      said,
    );
  },
);
