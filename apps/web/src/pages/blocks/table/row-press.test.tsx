import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import { holdStopped } from "../../../apps/gate";
import { pageQuery, shellQuery, type Shell } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import type { Action } from "../records/data";
import { tableQuery } from "./data";
import {
  ANSWER,
  APP,
  APPROVE,
  ENTITY,
  INPUTS,
  TARGET,
  type ShellApp,
} from "./row-press.fixture";
import { startsOnRows } from "./row-press";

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

/** What was posted, and what the next post is answered. */
const posted: unknown[] = [];
let answer: [status: number, body: unknown];
const answering = (status: number, body: unknown) => {
  posted.length = 0;
  answer = [status, body];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return Response.json({}, { status: 404 });
    posted.push(await request.json());
    return Response.json(answer[1], { status: answer[0] });
  });
};
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const show = ({
  app = {},
  masked,
  actions = [APPROVE],
}: {
  app?: Partial<ShellApp> | null;
  masked?: string[];
  actions?: Action[];
} = {}) => {
  answering(202, { status: "pending", send_id: "s-1", record: null });
  const shell: Shell = {
    ...SHELL,
    apps: app === null ? [] : [{ ...APP, ...app }],
  };
  return openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, shell);
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions,
      sections: [{ blocks: [{ table: INPUTS }] }],
    });
    client.setQueryData(
      tableQuery(
        INPUTS,
        pageFilters(
          shell.filters,
          {},
          { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
        ),
        null,
        undefined,
        "person:viewer",
      ).queryKey,
      { ...ANSWER, ...(masked && { masked }) },
    );
  });
};

const rows = () => [
  ...document.querySelectorAll("[data-block=table] tbody tr.data-row"),
];
const buttons = (row: Element | undefined) =>
  [...(row?.querySelectorAll("button") ?? [])].filter(
    ({ textContent }) => textContent === "Approve order",
  );
const submit = () => {
  const found = document.querySelector<HTMLButtonElement>(
    "dialog[data-side-sheet] button[type=submit]",
  );
  if (!found) throw new Error("No button");
  return found;
};
const press = (button: HTMLElement | undefined) =>
  act(() => {
    button?.click();
    return Promise.resolve();
  });
const open = () => press(buttons(rows()[0])[0]);

it("sends the row's key and the menu's version to the app it names, once confirmed", async () => {
  await show();
  expect(rows()).toHaveLength(2);
  expect(rows().map((row) => buttons(row).length)).toEqual([1, 0]);
  await open();
  expect(
    document.querySelector("dialog[data-side-sheet]")?.textContent,
  ).toContain("Goes to Purchasing");
  await press(submit());
  expect(submit().textContent).toBe("Confirm Approve order");
  expect(posted).toEqual([]);
  await press(submit());
  await vi.waitFor(() => {
    expect(posted).toEqual([
      {
        entity_key: "PO-1",
        fields: {},
        press_id: expect.any(String) as string,
        app_version: "menu-1",
      },
    ]);
  });
});

it.each([
  ["the menu has no such app", { app: null }],
  [
    "the person lacks the operation's permission",
    { app: { permissions: ["see_orders"] } },
  ],
  ["the page offers them no such action", { actions: [] }],
  [
    "the action is on another entity than the rows",
    { actions: [{ ...APPROVE, entity: "partners.partner_id" }] },
  ],
  [
    "an action that sends elsewhere is on another entity",
    {
      actions: [
        {
          ...APPROVE,
          entity: "partners.partner_id",
          target: { connection: "crm", handler: "approve_order" },
        },
      ],
    },
  ],
])("draws no button while %s", async (_, given) => {
  await show(given);
  expect(rows()).toHaveLength(2);
  expect(rows().flatMap(buttons)).toEqual([]);
  expect(document.querySelector("[data-block=table]")?.textContent).not.toMatch(
    /Purchasing|masked|may not be sent/u,
  );
});

it.each([
  [
    "the app is paused",
    { app: { paused: { by: "Alex Example", at: "2026-11-02T13:05:00Z" } } },
    "Purchasing is paused",
  ],
  ["the key came masked", { masked: [ENTITY] }, "Key masked for you"],
  [
    "the key may not leave for the app",
    { actions: [{ ...APPROVE, target: { ...TARGET, key_held: true } }] },
    "Key may not be sent",
  ],
] satisfies [string, Parameters<typeof show>[0], string][])(
  "says why there is no button while %s",
  async (_, given, words) => {
    await show(given);
    expect(rows().flatMap(buttons)).toEqual([]);
    expect(rows()[0]?.textContent).toContain(words);
  },
);

it("knows the entity of the rows by their name, or by the key they are read by", () => {
  const records = { ...APPROVE, target: { records: "note" } } as Action;
  expect(startsOnRows(APPROVE, ENTITY, ENTITY)).toBe(true);
  expect(startsOnRows(APPROVE, "order_id", "order_id")).toBe(true);
  // A label's rows, read by the key of what they name.
  expect(startsOnRows(records, "orders.number", ENTITY)).toBe(true);
  // An app is sent the value of the rows, never that key.
  expect(startsOnRows(APPROVE, "orders.number", ENTITY)).toBe(false);
  expect(startsOnRows(records, "orders.city", "orders.city")).toBe(false);
  expect(startsOnRows(records, "id", "id")).toBe(false);
  expect(startsOnRows(records, [{ dimension: ENTITY }], ENTITY)).toBe(false);
});

it("sends nothing from a panel whose app stopped while it stood open", async () => {
  const { client } = await show();
  await open();
  act(() => {
    holdStopped(client, "purchasing", "paused");
  });
  expect(submit().disabled).toBe(true);
  expect(
    document.querySelector("dialog[data-side-sheet]")?.textContent,
  ).toContain("Purchasing is paused, so nothing is sent.");
  const form = document.querySelector<HTMLFormElement>(
    "dialog[data-side-sheet] form",
  );
  await act(() => {
    form?.requestSubmit();
    form?.requestSubmit();
    return Promise.resolve();
  });
  expect(posted).toEqual([]);
  expect(rows().flatMap(buttons)).toEqual([]);
});

it("stops every button of the app once the api says that it is paused", async () => {
  await show();
  await open();
  answering(409, {
    error: "actions.paused",
    message: "Purchasing is paused by Alex Example, so nothing is sent to it.",
  });
  await press(submit());
  await press(submit());
  // The post is seen before its 409 is read: all that follows from the
  // answer is waited for together.
  await vi.waitFor(() => {
    expect(posted).toHaveLength(1);
    expect(submit().disabled).toBe(true);
    expect(rows().flatMap(buttons)).toEqual([]);
    expect(rows()[0]?.textContent).toContain("Purchasing is paused");
  });
});
