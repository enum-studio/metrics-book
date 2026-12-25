/** The one dialog between a script and what leaves: it says everything, and only its yes counts. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import type { LeavingRow } from "../api/client";
import { hearReader } from "../api/reader";
import type { Action } from "../pages/blocks/records/data";
import { useActionConfirm } from "./action-confirm";
import type { Answer, Confirm, Look, Save } from "./calls";

vi.mock("../api/client", async (original) => {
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
  name: "list_product",
  label: "List in shop",
  roles: [],
  entity: "products.id",
  target: { connection: "shop", handler: "list_product" },
  services: { shop: "Example Shop" },
  fields: [
    { name: "stock_level", type: "number", unit: "EUR" },
    { name: "note", type: "text" },
  ],
} as unknown as Action;
const NOTE = {
  name: "add_note",
  label: "Add note",
  roles: [],
  target: { records: "note" },
  confirm: true,
  fields: [{ name: "note", type: "text" }],
} as unknown as Action;
const ID = "0b5c9a1e-7d3f-4c57-9a43-1f2e3d4c5b6a";

const row = (price: string, digest: string): LeavingRow => ({
  read_at: "2026-12-24T09:12:00Z",
  digest,
  name: { dimension: "products.title", text: "Red mug", hidden: false },
  columns: [
    { name: "products.price", label: "Price", value: price, type: "number" },
    { name: "products.season", value: "Autumn", type: "text" },
  ],
});
const SAVE: Save = {
  name: "list_product",
  body: {
    entity_key: "P-1",
    fields: { stock_level: 1200, note: "Two\u202eowt" },
  },
};

let root: Root | undefined;
let confirm: Confirm;
/** What else the script may ask for. */
let others: Action[] = [];
function Shell() {
  const asks = useActionConfirm(
    [LIST, NOTE, ...others],
    "Shop floor",
    "person:kim",
  );
  ({ confirm } = asks);
  return asks.dialog;
}
const render = () => {
  act(() => {
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <Shell />
      </QueryClientProvider>,
    );
  });
};
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  render();
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  others = [];
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const dialog = () => document.querySelector("dialog");
const said = () => dialog()?.textContent ?? "";
const button = (words: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(
    ({ textContent }) => textContent === words,
  );
const until = (holds: () => void) => vi.waitFor(holds, { timeout: 20_000 });
/** Asks, and waits for the dialog. The answer is kept beside it. */
async function ask(save: Save) {
  const given: { answer?: Answer } = {};
  await act(async () => {
    void confirm(save, new AbortController().signal).then((answer) => {
      given.answer = answer;
    });
    await Promise.resolve();
  });
  await until(() => {
    expect(dialog()).not.toBeNull();
  });
  return given;
}
const press = async (words: string) => {
  await until(() => {
    expect(button(words)?.disabled).toBe(false);
  });
  await act(async () => {
    button(words)?.click();
    await Promise.resolve();
  });
};
const looking = (look: Look) => ({
  ...SAVE,
  look: () => Promise.resolve(look),
});

it("says who asks, for which row, every field in words and every value that goes with it, once", async () => {
  const look = { row: row("1249.5", "one") };
  const given = await ask(looking(look));
  const rows = [...(dialog()?.querySelectorAll("dl > div") ?? [])].map(
    ({ textContent }) => textContent,
  );
  expect(rows).toEqual([
    "Asked byShop floor",
    "ForRed mug (P-1)",
    "Stock level1,200 EUR",
    "NoteTwo<U+202E>owt",
    "Price1,249.5",
    "SeasonAutumn",
  ]);
  expect(said()).toContain("Also sent from this row");
  expect(said()).toContain("This is sent to Example Shop with your access");
  // Neither the action's name nor a key of its file is on the screen.
  expect(said()).not.toMatch(/list_product|stock_level|from_row/u);
  await press("Confirm");
  // The yes is to the very answer that was drawn.
  expect(given.answer).toEqual({ seen: look });
});

it("writes a day in words and an amount with what it counts, from an app's own list", async () => {
  others = [
    {
      name: "send_order",
      label: "Send order",
      to: "Orders",
      confirm: true,
      fields: [
        { name: "wanted_by", type: "date" },
        { name: "delivered_by", type: "date" },
        { name: "paid_by", type: "date" },
        { name: "amount", type: "number", unit: "DKK" },
      ],
    } as unknown as Action,
  ];
  render();
  await ask({
    name: "send_order",
    body: {
      entity_key: "PO-1042",
      fields: {
        supplier: "Example Supplier",
        wanted_by: "2027-01-20",
        // No such day, so it stands as it is sent and never as 2 March.
        delivered_by: "2027-02-30",
        // Nor does the year 26 read as 2026.
        paid_by: "0026-01-20",
        amount: 4140,
      },
    },
  });
  const rows = [...(dialog()?.querySelectorAll("dl > div") ?? [])].map(
    ({ textContent }) => textContent,
  );
  expect(rows.slice(2)).toEqual([
    "SupplierExample Supplier",
    "Wanted by20 Jan 2027",
    "Delivered by2027-02-30",
    "Paid by0026-01-20",
    "Amount4,140 DKK",
  ]);
});

it("adds the name where another action reads the same, also for one that nothing declares", async () => {
  const heading = () => dialog()?.querySelector("h2")?.textContent;
  await ask(looking({}));
  expect(heading()).toBe("List in shop");
  await press("Cancel");
  others = [{ ...LIST, name: "end_product", label: "list in  Shop" }];
  render();
  await ask(looking({}));
  expect(heading()).toBe("List in shop (list_product)");
  await press("Cancel");
  await ask({ ...looking({}), name: "list_in_shop" });
  expect(heading()).toBe("List in shop (list_in_shop)");
});

it("has nothing to confirm where the person may not do it on this row", async () => {
  const given = await ask(looking({ refused: "Not on this row." }));
  expect(said()).toContain("Not on this row.");
  expect(said()).not.toContain("Stock level");
  await new Promise((resolve) => setTimeout(resolve, 700));
  // No greyed-out button stands for what may not be done: only Close.
  expect(button("Confirm")).toBeUndefined();
  expect(button("Delete")).toBeUndefined();
  await press("Close");
  expect(given.answer).toBe(false);
});

it("shows what a value was beside what it is, and who the row was", async () => {
  const now = { ...row("1399", "two") };
  now.name = { dimension: "products.title", text: "Blue mug", hidden: false };
  await ask({
    ...SAVE,
    row: {
      values: now,
      before: row("1249.5", "one"),
      said: "It changed.",
      units: { stock_level: "DKK" },
    },
  });
  // The api's own unit, which the first dialog had, and not the declared one.
  expect(said()).toContain("DKK");
  expect(said()).not.toContain("EUR");
  expect(said()).toContain("It changed.");
  expect(said()).toContain("Price1,249.5 to 1,399");
  expect(said()).toContain("SeasonAutumn");
  expect(said()).toContain("ForRed mug to Blue mug (P-1)");
});

it.each([
  ["got a value", null, "2026-12-01", "Listedempty to 1 Dec 2026"],
  ["lost its value", "100", null, "Listed100 to empty"],
  ["became an empty text", "100", "", "Listed100 to empty"],
  // Nothing and an empty text differ for the service, so both are still told apart.
  ["was nothing and is an empty text", null, "", "Listedempty to (empty)"],
])("says empty of a value that %s", async (_, was, is, words) => {
  const listed = (value: string | null, digest: string): LeavingRow => ({
    ...row("10", digest),
    columns: [
      {
        name: "products.listed",
        label: "Listed",
        value,
        type: typeof is === "string" && is !== "" ? "date" : "text",
      },
    ],
  });
  await ask({
    ...SAVE,
    row: {
      values: listed(is, "two"),
      before: listed(was, "one"),
      said: "It changed.",
    },
  });
  expect(said()).toContain(words);
  expect(said()).not.toContain("no value");
});

it("says that it deletes, on a button that looks like it", async () => {
  await ask(looking({ row: row("10", "one"), deletes: { confirm: "token" } }));
  expect(said()).toContain("This deletes it.");
  expect(button("Confirm")).toBeUndefined();
  expect(button("Delete")?.className).toContain("destructive");
  // It is no value anybody can read.
  expect(said()).not.toContain("token");
});

it("says of a repeat that it may have gone through", async () => {
  await ask(looking({ again: true }));
  expect(said()).toContain(
    "This may have been sent already. If it was, nothing more is sent.",
  );
});

it.each([
  ["a hide", { record_id: ID, hide: true as const }, "NoteBroken"],
  [
    "an edit",
    { record_id: ID, fields: { note: "Repaired" } },
    "NoteBroken to Repaired",
  ],
  [
    "an edit that empties a field",
    { record_id: ID, fields: { note: "" } },
    "NoteBroken to empty",
  ],
])("names the row of %s, and never the record's id", async (_, body, note) => {
  vi.stubGlobal("fetch", (request: Request) =>
    Promise.resolve(
      Response.json(
        request.url.includes("/history")
          ? {
              records: [
                { id: ID, key: "P-1", metric: null, version: 1, fields: {} },
                {
                  id: ID,
                  key: "P-1",
                  metric: null,
                  version: 2,
                  fields: { note: "Broken" },
                },
              ],
            }
          : { allowed: true, text: "", fields: [], row: row("10", "one") },
      ),
    ),
  );
  await ask({ name: "add_note", body });
  expect(said()).toContain("ForRed mug (P-1)");
  expect(said()).toContain(note);
  expect(said()).not.toContain(ID);
});

it("shows the id only where nothing else can be read of the record", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json({}, { status: 404 })),
  );
  await ask({ name: "add_note", body: { record_id: ID, hide: true } });
  expect(said()).toContain(`Record${ID}`);
});

it("closes with a no once somebody else is signed in", async () => {
  const given = await ask(looking({ row: row("10", "one") }));
  act(() => {
    hearReader("person:robin:v1");
  });
  expect(dialog()).toBeNull();
  await until(() => {
    expect(given.answer).toBe(false);
  });
});
