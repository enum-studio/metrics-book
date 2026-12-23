import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import vectors from "@metrics-book/app/vectors.json" with { type: "json" };
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";

// The app as it runs, at the address the package's test tokens were made for,
// with their public keys served the way Metrics Book serves its own.
let keyServer: Server;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  keyServer = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(vectors.keys));
  });
  await new Promise<void>((resolve) => {
    keyServer.listen(0, "127.0.0.1", resolve);
  });
  const { port } = keyServer.address() as AddressInfo;
  app = createApp({
    stack: vectors.stack,
    origin: vectors.origin,
    keys: `http://127.0.0.1:${String(port)}/keys`,
  });
});
afterAll(() => {
  keyServer.close();
});

/** Asks the app for a path, carrying the test token of that name. */
const ask = (path: string, name?: string, method = "GET") => {
  const headers = new Headers();
  const vector = vectors.vectors.find((each) => each.name === name);
  if (name !== undefined)
    headers.set("Authorization", `Bearer ${(vector?.parts ?? []).join(".")}`);
  return app(new Request(`${vectors.origin}${path}`, { method, headers }));
};
const ROUTES = [
  ["GET", "/api/orders"],
  ["POST", "/api/orders/1/received"],
  ["GET", "/api/a-route-nobody-wrote"],
] as const;

it.each(ROUTES)("refuses %s %s without a token", async (method, path) => {
  expect((await ask(path, undefined, method)).status).toBe(401);
});

it.each(vectors.vectors.filter(({ valid }) => !valid))(
  "refuses every /api/ route to a token that is wrong: $name",
  async ({ name }) => {
    for (const [method, path] of ROUTES)
      expect((await ask(path, name, method)).status).toBe(401);
  },
);

it("refuses each permission the person lacks, by name", async () => {
  for (const [method, path, permission] of [
    ["GET", "/api/orders", "see_orders"],
    ["POST", "/api/orders/1/received", "edit_orders"],
  ] as const) {
    const answer = await ask(path, "valid, holding nothing", method);
    expect(answer.status).toBe(403);
    expect(await answer.json()).toMatchObject({
      error: "missing_permission",
      permission,
    });
  }
});

it("shows the orders, and marks one as received", async () => {
  const { orders } = (await (await ask("/api/orders", "valid")).json()) as {
    orders: { id: number; received: boolean }[];
  };
  expect(orders.find(({ id }) => id === 1)?.received).toBe(false);
  const answer = await ask("/api/orders/1/received", "valid", "POST");
  expect(await answer.json()).toMatchObject({ order: { received: true } });
  expect((await ask("/api/orders/9/received", "valid", "POST")).status).toBe(
    404,
  );
});

it("lets its Metrics Book frame the page, and nobody else", async () => {
  const page = await ask("/orders");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")?.split("; ")).toContain(
    `frame-ancestors ${vectors.stack}`,
  );
  const html = await page.text();
  expect(html).toContain(`href="${vectors.stack}/brand/palette.css"`);
  expect(html).not.toContain("{{");
});

it("knows the permissions its code asks for, in the manifest", async () => {
  const manifest = await ask("/.well-known/metrics-book.json");
  const { permissions } = (await manifest.json()) as { permissions: string[] };
  const code = readFileSync(new URL("app.ts", import.meta.url), "utf8");
  const asked = [...code.matchAll(/need\(who, "([a-z_]+)"\)/gu)].map(
    ([, name]) => name,
  );
  expect(new Set(permissions)).toEqual(new Set(asked));
});

it("does not start without its two addresses", () => {
  expect(() => readConfig({})).toThrow(/METRICS_BOOK_URL/u);
  expect(() =>
    readConfig({ METRICS_BOOK_URL: "https://metrics.example.com" }),
  ).toThrow(/APP_ORIGIN/u);
});
