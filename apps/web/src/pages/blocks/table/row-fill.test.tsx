import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import { pageQuery, shellQuery, type Shell } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import type { Action } from "../records/data";
import { tableQuery } from "./data";
import { rowFill } from "./row-fill";
import { ANSWER, APP, APPROVE, ENTITY, INPUTS } from "./row-press.fixture";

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

const posted: unknown[] = [];
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const FILLS: Action = {
  ...APPROVE,
  fields: [
    { name: "amount", type: "number" },
    { name: "comment", type: "text", max: 500 },
  ],
};
/** The same fields on an action with a handler, which asks for no confirm. */
const HANDLED: Action = {
  ...FILLS,
  services: { crm: "CRM" },
  target: { connection: "crm", handler: "approve_order" },
};
const TABLE = {
  ...INPUTS,
  columns: [...INPUTS.columns, "orders.note"],
  fill: { approve_order: { amount: "sales", comment: "orders.note" } },
};
const table = (sales: number, note: string | null) => ({
  ...ANSWER,
  rows: [{ [ENTITY]: "PO-1", sales, "orders.note": note }],
});
/** `openAt` sets the clock to noon, so the seeded answer was read then. */
const fresh = (loadedAt: string) => ({
  complete: true,
  transformed_at: null,
  inputs: [
    {
      node_id: "dlt_source:shop.orders",
      label: "Orders",
      loaded_at: loadedAt,
      source_updated_at: null,
      behind: false,
    },
  ],
});
const BEFORE = `${TODAY}T10:00:00Z`;
const AFTER = `${TODAY}T12:30:00Z`;

const show = async ({
  answer = table(1234.5678, "Two pallets"),
  masked,
  loadedAt,
  action = FILLS,
}: {
  answer?: ReturnType<typeof table>;
  masked?: string[];
  loadedAt?: string;
  action?: Action;
} = {}) => {
  posted.length = 0;
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return Response.json({}, { status: 404 });
    // Opening the page notes the visit, and nothing else may be posted unseen.
    if (new URL(request.url).pathname === "/api/v1/me/recents")
      return Response.json({}, { status: 404 });
    posted.push(await request.json());
    return Response.json(
      { status: "pending", send_id: "s-1", record: null },
      { status: 202 },
    );
  });
  const shell: Shell = { ...SHELL, apps: [APP] };
  const page = {
    ...PAGE,
    actions: [action],
    sections: [{ blocks: [{ table: TABLE }] }],
    ...(loadedAt !== undefined && { data_freshness: fresh(loadedAt) }),
  };
  const key = tableQuery(
    TABLE,
    pageFilters(
      shell.filters,
      {},
      { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
    ),
    null,
    undefined,
    "person:viewer",
  ).queryKey;
  const opened = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, shell);
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    client.setQueryData(key, { ...answer, ...(masked && { masked }) });
  });
  return { ...opened, page, key };
};

const press = (button: HTMLElement | null | undefined) =>
  act(() => {
    button?.click();
    return Promise.resolve();
  });
const open = () =>
  press(
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        "[data-block=table] tbody tr.data-row button",
      ),
    ].find(({ textContent }) => textContent === "Approve order"),
  );
const panel = () => {
  const found = document.querySelector("dialog[data-side-sheet]");
  if (!found) throw new Error("No panel");
  return found;
};
const field = (name: string) => {
  const found = panel().querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `form [name=${name}]`,
  );
  if (!found) throw new Error(`No field ${name}`);
  return found;
};
const submit = () =>
  panel().querySelector<HTMLButtonElement>("button[type=submit]");

/** Types into a field as a person does, so that React hears of it. */
const type = (name: string, value: string) =>
  act(() => {
    const box = field(name);
    const prototype =
      box instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    return Promise.resolve();
  });
/** What the panel says of changed values. */
const changes = () =>
  [...panel().querySelectorAll("form p")]
    .map(({ textContent }) => textContent)
    .filter((text) => text.includes(" to "));

it("starts a handler action's fields from the row and says what changed", async () => {
  await show({ action: HANDLED, answer: table(100, "Two pallets") });
  await open();
  expect(field("amount").value).toBe("100");
  expect(field("comment").value).toBe("Two pallets");
  expect(changes()).toEqual([]);
  await type("amount", "120");
  expect(changes()).toEqual(["100 to 120"]);
  await press(submit());
  await vi.waitFor(() => {
    expect(posted).toEqual([
      {
        entity_key: "PO-1",
        fields: { amount: 120, comment: "Two pallets" },
        press_id: expect.any(String) as string,
      },
    ]);
  });
});

it("says a changed number whole, and nothing once it is the same number again", async () => {
  await show();
  await open();
  await type("amount", "1300.000125");
  expect(changes()).toEqual(["1,234.5678 to 1,300.000125"]);
  await type("amount", "1234.56780");
  expect(changes()).toEqual([]);
  await type("amount", "");
  expect(changes()).toEqual(["1,234.5678 to empty"]);
});

it("says a changed text, and nothing once it is changed back", async () => {
  await show({ answer: table(30, "Two pallets\r\nby Friday") });
  await open();
  await type("comment", "Checked");
  expect(changes()).toEqual(["Two pallets\nby Friday to Checked"]);
  await type("comment", "Two pallets\nby Friday");
  expect(changes()).toEqual([]);
});

it("says nothing of a field the row left empty", async () => {
  await show({ answer: table(30, null) });
  await open();
  await type("comment", "Checked");
  expect(changes()).toEqual([]);
});

it("starts the fields from the row and posts what stands in them", async () => {
  await show();
  await open();
  // As the row holds it, never rounded or formatted.
  expect(field("amount").value).toBe("1234.5678");
  expect(field("comment").value).toBe("Two pallets");
  field("amount").value = "45";
  await press(submit());
  await press(submit());
  await vi.waitFor(() => {
    expect(posted).toEqual([
      {
        entity_key: "PO-1",
        fields: { amount: 45, comment: "Two pallets" },
        press_id: expect.any(String) as string,
        app_version: "menu-1",
      },
    ]);
  });
});

it("leaves a masked column's field empty, and one with no value", async () => {
  await show({
    answer: table(30, "f3a9c1"),
    masked: ["orders.note"],
  });
  await open();
  expect(field("amount").value).toBe("30");
  expect(field("comment").value).toBe("");
  expect(panel().innerHTML).not.toContain("f3a9c1");
});

it("keeps what the panel shows over a later read of the table", async () => {
  const { client, key } = await show();
  await open();
  field("comment").value = "Checked";
  act(() => {
    client.setQueryData(key, table(99, "Another note"));
  });
  expect(field("amount").value).toBe("1234.5678");
  expect(field("comment").value).toBe("Checked");
});

it.each([
  ["a load after the row was read", AFTER, true],
  ["a load before it", BEFORE, false],
  ["a page with no freshness", undefined, false],
])("says as of when the row was read after %s: %s", async (_, at, said) => {
  await show({ ...(at !== undefined && { loadedAt: at }) });
  await open();
  const text = panel().textContent;
  if (said) expect(text).toContain("Filled from the row, as of 24 Nov, 12:00");
  else expect(text).not.toContain("Filled from the row");
});

it("says so after a rebuild with no new load", async () => {
  const { client, page } = await show({ loadedAt: BEFORE });
  act(() => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...page,
      data_freshness: { ...fresh(BEFORE), transformed_at: AFTER },
    });
  });
  await open();
  expect(panel().textContent).toContain("Filled from the row, as of");
});

it("says so once a load lands while the panel is open", async () => {
  const { client, page } = await show({ loadedAt: BEFORE });
  await open();
  expect(panel().textContent).not.toContain("Filled from the row");
  act(() => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...page,
      data_freshness: fresh(AFTER),
    });
  });
  await vi.waitFor(() => {
    expect(panel().textContent).toContain("Filled from the row, as of");
  });
});

it.each([
  ["a choice among its options", { type: "choice" }, "open", "open"],
  ["a choice outside them", { type: "choice" }, "shut", undefined],
  ["a plain date", { type: "date" }, "2026-02-28", "2026-02-28"],
  ["a time", { type: "date" }, "2026-02-28T10:00:00Z", undefined],
  ["no such day", { type: "date" }, "2026-02-30", undefined],
  ["a number held as text", { type: "number" }, "12.50", "12.50"],
  ["words for a number", { type: "number" }, "many", undefined],
  ["a number with zeros to spare", { type: "number" }, "1200.00", "1200.00"],
  ["an exponent of the same value", { type: "number" }, "1.25e3", "1.25e3"],
  ["a 19 digit id", { type: "number" }, "1234567890123456789", undefined],
  [
    "more digits than fit",
    { type: "number" },
    "0.12345678901234567",
    undefined,
  ],
  ["a number already rounded", { type: "number" }, 2 ** 53, undefined],
  ["an id already rounded", { type: "text" }, 2 ** 53, undefined],
  [
    "the last whole number held exactly",
    { type: "text" },
    2 ** 53 - 1,
    "9007199254740991",
  ],
  ["a number written in hex", { type: "number" }, "0x10", undefined],
  ["no value", { type: "text" }, null, undefined],
  ["an empty text", { type: "text" }, "", undefined],
  ["a yes or no field", { type: "bool" }, true, undefined],
] satisfies [string, object, unknown, string | undefined][])(
  "takes %s",
  (_, declared, value, expected) => {
    const action = {
      ...APPROVE,
      fields: [{ name: "it", options: ["open"], ...declared }],
    } as Action;
    expect(
      rowFill({
        fill: { approve_order: { it: "shop.state" } },
        action,
        columns: [
          { name: "state", kind: "metric", bar: false, dataset: "shop" },
        ],
        row: { state: value },
        hidden: () => false,
      }),
    ).toEqual(expected === undefined ? {} : { it: expected });
  },
);
