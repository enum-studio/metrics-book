import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import file from "../vectors.json" with { type: "json" };
import { metricsBook, numbers, ReadRefused, type Person } from "./server.js";

// A stack over real HTTP, as far as a read needs one: its keys and its reads.
type Asked = { url: string; headers: IncomingMessage["headers"]; body: string };
let asked: Asked[] = [];
let answer: { status: number; body: unknown; location?: string };
let server: Server;
let stack: string;
beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      if (request.url === "/keys") {
        response.end(JSON.stringify(file.keys));
        return;
      }
      asked.push({ url: request.url ?? "", headers: request.headers, body });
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
});
afterAll(() => {
  server.close();
});

const valid = file.vectors.find((each) => each.valid);
if (valid === undefined) throw new Error("no valid vector");
const token = valid.parts.join(".");
const person = () =>
  metricsBook({
    stack: file.stack,
    origin: file.origin,
    keys: `${stack}/keys`,
  }).person(
    new Request(file.origin, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
const figures = () =>
  numbers({ stack, app: "purchasing", key: "the-account-key" });
const answered = (who: Person) => ({
  read: "stock",
  for: { kind: "person", id: who.id },
});

it("asks with the account's key, and the person's token only for a person", async () => {
  const who = await person();
  answer = { status: 200, body: answered(who) };
  await expect(
    figures()
      .for(who)
      .read("stock", { keys: ["A-1"] }),
  ).resolves.toEqual(answered(who));
  await figures().read("stock");
  expect(asked.map(({ url, body }) => [url, body])).toEqual([
    ["/api/v1/apps/purchasing/reads/stock", '{"keys":["A-1"]}'],
    ["/api/v1/apps/purchasing/reads/stock", "{}"],
  ]);
  expect(asked.map(({ headers }) => headers.authorization)).toEqual([
    "Bearer the-account-key",
    "Bearer the-account-key",
  ]);
  expect(asked.map(({ headers }) => headers["metrics-book-person"])).toEqual([
    token,
    undefined,
  ]);
});

it("takes only the person it checked, and no one else's numbers for them", async () => {
  const who = await person();
  expect(() => figures().for({ ...who })).toThrow("not a copy");
  answer = {
    status: 200,
    body: { read: "stock", for: { kind: "person", id: "someone-else" } },
  };
  await expect(figures().for(who).read("stock")).rejects.toMatchObject({
    code: "other_reader",
  });
  answer = {
    status: 200,
    body: { read: "stock", for: { kind: "service_account", id: who.id } },
  };
  await expect(figures().for(who).read("stock")).rejects.toBeInstanceOf(
    ReadRefused,
  );
});

it("says why a read was refused, without the key or the token", async () => {
  const who = await person();
  answer = {
    status: 403,
    body: { error: "forbidden", message: "You can't do this." },
  };
  const error: unknown = await figures()
    .for(who)
    .read("stock")
    .catch((cause: unknown) => cause);
  expect(error).toMatchObject({
    status: 403,
    code: "forbidden",
    message: "You can't do this.",
  });
  expect(String((error as Error).stack)).not.toContain("the-account-key");
  expect(String((error as Error).stack)).not.toContain(token);
});

it("says what to do where the person's token is too old to read with, as a cookie's often is", async () => {
  const who = await person();
  answer = {
    status: 403,
    body: { error: "app_token_refused", message: "That is not a live token." },
  };
  const error: unknown = await figures()
    .for(who)
    .read("stock")
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ReadRefused);
  expect(error).toMatchObject({ status: 403, code: "app_token_refused" });
  expect((error as Error).message).toContain("mb.fetch");
});

it("follows no redirect with its key", async () => {
  answer = { status: 307, body: {}, location: `${stack}/elsewhere` };
  await expect(figures().read("stock")).rejects.toThrow();
  expect(asked.map(({ url }) => url)).toEqual([
    "/api/v1/apps/purchasing/reads/stock",
  ]);
});

it("sends a key to https or this machine alone", () => {
  expect(() =>
    numbers({ stack: "http://metrics.example.com", app: "a", key: "k" }),
  ).toThrow("exact origin");
});
