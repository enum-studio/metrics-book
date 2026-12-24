import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { createAssistantRights } from "./assistant-rights.js";
import type { AssistantTool, Refuser } from "./assistant-tools.js";

const tool = (name: string, level: "look" | "ask" | null, app: string) =>
  ({
    name,
    level,
    switches: [app],
    label: name,
    about: app,
    kind: "action",
  }) as unknown as AssistantTool;
const tools = [
  tool("find", "look", "shop"),
  tool("approve", "ask", "shop"),
  tool("stock", "look", "purchasing"),
  tool("note", null, "shop"),
];
const asked: Principal[] = [];
const rights = createAssistantRights({
  access: {
    tools,
    verdicts: (principal, each) => {
      asked.push(principal);
      return Promise.resolve(
        each.map(({ level }): Exclude<Refuser, "choice"> | null =>
          principal.roles.includes("buyer")
            ? level === null
              ? "file"
              : principal.client_id === "withheld"
                ? "ceiling"
                : null
            : "person",
        ),
      );
    },
  },
  roles: () => Promise.resolve([{ role: "buyer" }, { role: "viewer" }]),
  pool: {
    query: ((text: string, [, client]: string[]) =>
      Promise.resolve({
        rows: text.includes("assistant_choice")
          ? client === "off"
            ? []
            : [{ app: "shop", level: "ask" }]
          : [
              { client_id: "on", name: "Claude", scopes: ["apps:use"] },
              { client_id: "off", name: "ChatGPT", scopes: ["apps:use"] },
              { client_id: "old", name: null, scopes: ["metrics:read"] },
              { client_id: "withheld", name: "Other", scopes: ["apps:use"] },
            ],
      })) as never,
  },
});
const held = (rows: { tool: string; held_back_by: string | null }[]) =>
  Object.fromEntries(rows.map((row) => [row.tool, row.held_back_by]));

it("asks for each role as an assistant of somebody who holds it alone", async () => {
  asked.length = 0;
  const { roles } = await rights.ofRoles();
  expect(roles.map(({ role, tools: rows }) => [role, held(rows)])).toEqual([
    ["buyer", { find: null, approve: "not_served", stock: null, note: "file" }],
    [
      "viewer",
      { find: "person", approve: "person", stock: "person", note: "person" },
    ],
  ]);
  // Never as the person themselves, whom the ceiling is not asked about.
  for (const principal of asked) {
    expect(principal).toMatchObject({ kind: "person", via: "mcp" });
    expect(principal).not.toHaveProperty("nobody_calls");
  }
  await expect(rights.ofRoles("nobody")).rejects.toMatchObject({ status: 404 });
});

it("says for each connection of a person what the four answer", async () => {
  const { connections } = await rights.ofPerson({
    id: "p1",
    roles: ["buyer"],
    attributes: {},
  });
  expect(
    connections.map(({ client, uses_apps, tools: rows }) => [
      client.id,
      uses_apps,
      held(rows),
    ]),
  ).toEqual([
    [
      "on",
      true,
      { find: null, approve: "not_served", stock: "choice", note: "file" },
    ],
    [
      "off",
      true,
      { find: "choice", approve: "choice", stock: "choice", note: "file" },
    ],
    [
      "old",
      false,
      { find: "choice", approve: "choice", stock: "choice", note: "file" },
    ],
    [
      "withheld",
      true,
      { find: "ceiling", approve: "ceiling", stock: "ceiling", note: "file" },
    ],
  ]);
});
