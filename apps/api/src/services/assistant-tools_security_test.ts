import { expect, it } from "vitest";
import { doorOf } from "../access/action-question.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import {
  assistantTools,
  createAssistantAccess,
  RECORDS,
} from "./assistant-tools.js";

// Which tools a project gives, and which of the person, the file and the company says
// no to one. Cerbos is stood in for, so each no is given alone.

const see = { label: "See orders", roles: ["buyer"], writes: false };
const app = {
  name: "purchasing",
  label: "Purchasing",
  permissions: { see_orders: see, edit_orders: { ...see, writes: true } },
  reads: {
    stock: {
      permission: "see_orders",
      label: "Stock on hand",
      description: "Units on hand for each product, by its SKU.",
      metrics: [{ metric: "stock_on_hand", dataset: "stock" }],
      assistants: "look",
    },
    cost: {
      permission: "see_orders",
      metrics: [{ metric: "stock_cost", dataset: "stock" }],
    },
  },
};
const action = (over: object) =>
  ({
    name: "find_order",
    label: "Find an order",
    summary: "Find one order at the shop by its number.",
    roles: ["buyer"],
    fields: [],
    does: "read",
    starts_from: "nothing",
    target: { connection: "shop", operation: "get_order" },
    assistants: "look",
    ...over,
  }) as unknown as CatalogAction;
const approve = action({
  name: "approve_order",
  label: "Approve order",
  does: undefined,
  target: { app: "purchasing", label: "Purchasing", roles: ["buyer"] },
  assistants: "ask",
});
const catalog = (actions: CatalogAction[], apps: object[] = [app]) =>
  ({
    actions,
    apps,
    connections: [{ name: "shop", label: "The shop" }],
    record_types: [],
    shell: {},
  }) as unknown as PageCatalog;

const person: Principal = {
  kind: "person",
  id: "u-1",
  roles: ["buyer"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "s-1" },
};
const assistant: Principal = {
  ...person,
  via: "mcp",
  client_id: "c-1",
  scopes: ["metrics:read", "apps:use"],
  connection: {
    kind: "oauth",
    id: "c-1",
    sessionId: "s-1",
    issuedAt: 0,
    expiresAt: 0,
  },
};

/** The person's half answers `mine`, and an assistant's the two joined, as the authorizer does. */
function access(
  pages: PageCatalog,
  mine: (name: string) => boolean = () => true,
  ceiling: (name: string) => boolean = () => true,
) {
  const asked: { principal: Principal; resource: AccessResource }[] = [];
  const answer = (principal: Principal, name: string) =>
    mine(name) && (principal.nobody_calls === true || ceiling(name));
  const authorizer = {
    authorize: (principal: Principal, _: unknown, all: AccessResource[]) => {
      for (const resource of all) asked.push({ principal, resource });
      return Promise.resolve(all.map(({ id }) => answer(principal, id)));
    },
  } as unknown as Authorizer;
  return {
    asked,
    access: createAssistantAccess({
      authorizer,
      pages,
      decision: {
        mayRun: ({ principal, action: { name } }) =>
          Promise.resolve({
            datasets: [],
            run: answer(principal, name),
            all: answer(principal, name),
          }),
      },
    }),
  };
}
const levels = (pages: PageCatalog) =>
  Object.fromEntries(
    assistantTools(pages).map(({ name, level }) => [name, level]),
  );

it("makes a tool of each action and read, by the name of its app and its own", () => {
  const tools = assistantTools(catalog([action({}), approve]));
  expect(
    tools.map(({ name, level, switches, label, about }) => [
      name,
      level,
      switches,
      label,
      about,
    ]),
  ).toEqual([
    ["find_order", "look", ["shop"], "Find an order", "The shop"],
    [
      "purchasing_approve_order",
      "ask",
      ["purchasing"],
      "Approve order",
      "Purchasing",
    ],
    ["purchasing_stock", "look", ["purchasing"], "Stock on hand", "Purchasing"],
    ["purchasing_cost", null, ["purchasing"], "Cost", "Purchasing"],
  ]);
});

it("serves no level that does not fit, whatever a file that was never checked says", () => {
  const given = {
    writes: action({ name: "writes", does: undefined }),
    deletes: action({ name: "deletes", does: "delete" }),
    reads: action({ name: "reads", assistants: "ask" }),
    confirms: action({ name: "confirms", confirm: true }),
    row: action({ name: "row", from_row: ["orders.email"] }),
    silent: action({ name: "silent", assistants: undefined }),
  };
  expect(levels(catalog(Object.values(given), []))).toEqual(
    Object.fromEntries(Object.keys(given).map((name) => [name, null])),
  );
});

it("serves neither of two tools by one name, nor one a client could not name", () => {
  const twin = action({ name: "purchasing_stock" });
  const long = action({ name: "a".repeat(65) });
  expect(levels(catalog([twin, long]))).toEqual({ purchasing_cost: null });
});

it("asks for a service, every one of several, and for our own records apart", () => {
  const [both, note] = assistantTools(
    catalog(
      [
        action({
          name: "compare",
          target: { connections: ["shop", "book_keeping"], handler: "compare" },
        }),
        action({
          name: "add_note",
          does: undefined,
          assistants: "ask",
          target: { records: "note" },
        }),
      ],
      [],
    ),
  );
  expect([both?.switches, both?.about]).toEqual([
    ["shop", "book_keeping"],
    "The shop, Book keeping",
  ]);
  expect([note?.switches, note?.about]).toEqual([[RECORDS], "Records"]);
});

it("names who says no first: the person, then the file, then the company", async () => {
  const pages = catalog([action({}), approve]);
  const said = async (
    mine?: (name: string) => boolean,
    ceiling?: (name: string) => boolean,
  ) => {
    const { access: held } = access(pages, mine, ceiling);
    const found = await held.verdicts(assistant, held.tools);
    return Object.fromEntries(
      held.tools.map(({ name }, index) => [name, found[index]]),
    );
  };
  const open = {
    find_order: null,
    purchasing_approve_order: null,
    purchasing_stock: null,
    purchasing_cost: "file",
  };
  expect(await said()).toEqual(open);
  // Whoever may not is told nothing of what the file or the company would say.
  expect(
    await said(
      () => false,
      () => false,
    ),
  ).toEqual(
    Object.fromEntries(Object.keys(open).map((name) => [name, "person"])),
  );
  expect(await said(undefined, (name) => name !== "find_order")).toEqual({
    ...open,
    find_order: "ceiling",
  });
  // One permission of the app withheld takes its reads, and the app takes them all.
  for (const withheld of ["purchasing.see_orders", "purchasing"])
    expect(await said(undefined, (name) => name !== withheld)).toEqual({
      ...open,
      purchasing_stock: "ceiling",
      purchasing_cost: "file",
    });
});

it("asks the same of a tool that is withheld as of one that is not", async () => {
  const pages = catalog([], [app]);
  const count = async (mine: boolean) => {
    const { access: held, asked } = access(pages, () => mine);
    await held.verdicts(assistant, held.tools);
    return asked.length;
  };
  expect(await count(false)).toBe(await count(true));
});

it("says what a read asks for, with the level of its file, and is asked as the assistant", async () => {
  const { access: held, asked } = access(catalog([], [app]));
  await held.verdicts(
    assistant,
    held.tools.filter(({ level }) => level !== null),
  );
  const theirs = asked.filter(({ principal }) => principal === assistant);
  expect(doorOf(assistant)).toBe("assistant");
  expect(
    theirs.map(({ resource: { kind, id, asking } }) => [kind, id, asking]),
  ).toEqual([
    ["app", "purchasing", { does: "read", level: "look" }],
    [
      "app_permission",
      "purchasing.see_orders",
      { does: "read", level: "look" },
    ],
  ]);
});

it("says which service is sent what an assistant types, and of no other", async () => {
  const number = [{ name: "number", type: "text" }];
  const target = (connection: string) => ({
    target: { connection, operation: "get" },
  });
  const pages = {
    ...catalog([
      action({ name: "typed", fields: number, ...target("typed") }),
      action({ name: "keyed", starts_from: undefined, ...target("keyed") }),
      action({ name: "bare", ...target("bare") }),
      action({
        name: "writes",
        does: undefined,
        assistants: "ask",
        fields: number,
        ...target("writes"),
      }),
      action({
        name: "hidden",
        fields: number,
        ...target("bare"),
      }),
      action({
        name: "own",
        fields: number,
        target: { app: "purchasing", label: "Purchasing" },
      }),
    ]),
    connections: [],
  };
  const { access: held } = access(pages, (name) => name !== "hidden");
  expect(
    (await held.switches(assistant)).map(({ name, sends_out }) => [
      name,
      sends_out,
    ]),
  ).toEqual([
    ["bare", undefined],
    ["keyed", true],
    ["purchasing", undefined],
    ["typed", true],
    ["writes", undefined],
  ]);
});

it("offers a person only what holds a tool of theirs, and asking only where one asks", async () => {
  const pages = catalog([action({}), approve]);
  const { access: all } = access(pages);
  expect(await all.switches(assistant)).toEqual([
    { name: "purchasing", label: "Purchasing", asks: true },
    { name: "shop", label: "The shop", asks: false },
  ]);
  const { access: reads } = access(pages, (name) => name !== "approve_order");
  expect((await reads.switches(assistant))[0]).toEqual({
    name: "purchasing",
    label: "Purchasing",
    asks: false,
  });
  // What the company withholds from every assistant is no switch at all.
  const { access: none } = access(pages, undefined, () => false);
  expect(await none.switches(assistant)).toEqual([]);
});
