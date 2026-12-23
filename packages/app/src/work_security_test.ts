import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { work, WorkRefused, type Work } from "./server.js";

// A stack over real HTTP, as far as a piece of work needs one.
type Asked = { call: string; key: string | undefined; body: string };
let asked: Asked[] = [];
let answer: { status: number; body: unknown; location?: string };
let server: Server;
let stack: string;
beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      asked.push({
        call: `${String(request.method)} ${String(request.url)}`,
        key: request.headers.authorization,
        body,
      });
      response.writeHead(answer.status, {
        "Content-Type": "application/json",
        ...(answer.location !== undefined && { Location: answer.location }),
      });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  stack = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
beforeEach(() => {
  asked = [];
  answer = { status: 200, body: {} };
});
afterAll(() => {
  server.close();
});

const waiting = () =>
  work({ stack, app: "purchasing", key: "the-account-key" });
const piece: Work = {
  for: { permission: "edit_orders", where: { markets: ["DK"] } },
  title: "PO-1042 to Example Supplier",
  open: { name: "order", key: "PO-1042" },
  due: "2027-01-04",
};

it("sets and ends a piece, and reads the people, with the account's key", async () => {
  await waiting().set("order_to_approve", "PO/10 42", piece);
  await waiting().done("order_to_approve", "PO/10 42");
  const people = {
    people: [
      { id: "p-1", name: "Example Buyer", permissions: ["edit_orders"] },
    ],
    complete: true,
  };
  answer = { status: 200, body: people };
  expect(await waiting().people("edit_orders")).toEqual(people);

  const at = "/api/v1/apps/purchasing";
  expect(asked).toEqual([
    {
      call: `PUT ${at}/work/order_to_approve/PO%2F10%2042`,
      key: "Bearer the-account-key",
      body: JSON.stringify(piece),
    },
    {
      call: `DELETE ${at}/work/order_to_approve/PO%2F10%2042`,
      key: "Bearer the-account-key",
      body: "",
    },
    {
      call: `GET ${at}/people?permission=edit_orders`,
      key: "Bearer the-account-key",
      body: "",
    },
  ]);
});

it("asks for no address a name or a key could turn into another", async () => {
  for (const [name, key] of [
    ["order_to_approve", ".."],
    ["order_to_approve", "."],
    ["order_to_approve", ""],
    ["..", "people"],
  ] as const) {
    await expect(waiting().set(name, key, piece)).rejects.toThrow(
      "not . or ..",
    );
    await expect(waiting().done(name, key)).rejects.toThrow("not . or ..");
  }
  expect(asked).toEqual([]);
});

it("says why a call was refused, without the key", async () => {
  answer = {
    status: 409,
    body: {
      error: "app_work_limit",
      message: "This app has 10000 open pieces.",
    },
  };
  const error: unknown = await waiting()
    .set("order_to_approve", "PO-1", piece)
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkRefused);
  expect(error).toMatchObject({
    name: "WorkRefused",
    status: 409,
    code: "app_work_limit",
    message: "This app has 10000 open pieces.",
  });
  expect(String((error as Error).stack)).not.toContain("the-account-key");
});

it("follows no redirect with its key, and sends it to https alone", async () => {
  answer = { status: 307, body: {}, location: `${stack}/elsewhere` };
  await expect(waiting().people("edit_orders")).rejects.toThrow();
  expect(asked).toHaveLength(1);
  expect(() =>
    work({ stack: "http://metrics.example.com", app: "a", key: "k" }),
  ).toThrow("exact origin");
});
