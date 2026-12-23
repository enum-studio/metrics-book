/**
 * A part under `provides` is asked by a browser with a token for that part
 * alone (D17). No other token opens it, its token opens nothing else, and only
 * the stack's origin may read the answer.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { metricsBook, type PartRows, Refused } from "./server.js";

const STACK = "https://metrics.example.com";
const APP = "https://purchasing.example.com";
const URL_OF_PART = `${APP}/metrics-book/provides/on_order`;
const own = generateKeyPairSync("ed25519");
let server: Server;
let sdk: ReturnType<typeof metricsBook>;

beforeAll(async () => {
  const keys = [
    {
      ...own.publicKey.export({ format: "jwk" }),
      kid: "made-for-this-run",
      alg: "EdDSA",
    },
  ];
  server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ keys }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  sdk = metricsBook({
    stack: STACK,
    origin: APP,
    keys: `http://127.0.0.1:${String(port)}/keys`,
  });
});
afterAll(() => {
  server.close();
});

function token(use: string, claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const text = [
    { alg: "EdDSA", typ: "mb-app+jwt", kid: "made-for-this-run" },
    {
      iss: STACK,
      aud: APP,
      contract: "trial-1",
      use,
      sub: "person-1",
      email: "buyer@example.com",
      name: "Example Buyer",
      permissions: ["see_orders"],
      attributes: {},
      visit: "visit-1",
      iat: now,
      exp: now + 60,
      jti: "token-1",
      ...claims,
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  return `${text}.${sign(null, Buffer.from(text), own.privateKey).toString("base64url")}`;
}

const rows = vi.fn<() => PartRows>(() => ({
  "A-1": { units: 3 },
  "Z-9": { units: 999 },
}));
const ask = ({
  method = "POST",
  bearer,
  body = JSON.stringify({ contract: "trial-1", keys: ["A-1", "A-2"] }),
  origin = STACK,
}: {
  method?: string;
  bearer?: string;
  body?: string;
  origin?: string;
} = {}) =>
  sdk.provides(
    new Request(URL_OF_PART, {
      method,
      headers: {
        origin,
        ...(bearer !== undefined && { authorization: `Bearer ${bearer}` }),
      },
      ...(method === "POST" && { body }),
    }),
    "on_order",
    rows,
  );
const forPart = () => token("part:on_order");

/** What every answer says to a browser, whoever asked. */
function sharedWith(answer: Response) {
  expect(answer.headers.get("access-control-allow-origin")).toBe(STACK);
  expect(answer.headers.get("vary")).toBe("Origin");
  expect(answer.headers.get("access-control-allow-credentials")).toBeNull();
}

it("answers the preflight for the stack's origin alone, with no token", async () => {
  for (const origin of [STACK, "https://elsewhere.example.com", "null"]) {
    const answer = await ask({ method: "OPTIONS", origin });
    expect(answer.status).toBe(204);
    sharedWith(answer);
    expect(answer.headers.get("access-control-allow-methods")).toBe("POST");
    expect(answer.headers.get("access-control-allow-headers")).toBe(
      "authorization, content-type",
    );
    expect(answer.headers.get("access-control-max-age")).toBe("600");
  }
});

it("answers the keys asked and no other", async () => {
  const answer = await ask({ bearer: forPart() });
  expect(answer.status).toBe(200);
  sharedWith(answer);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(await answer.json()).toEqual({ rows: { "A-1": { units: 3 } } });
});

it.each([
  ["no token", undefined],
  ["the app's own token", () => token("app")],
  ["another part's token", () => token("part:on_hand")],
  ["a token for another app", () => token("part:on_order", { aud: STACK })],
  ["an old token", () => token("part:on_order", { exp: 1 })],
  ["a token that is none", () => "a.b.c"],
])("refuses %s, and looks nothing up", async (_name, bearer) => {
  rows.mockClear();
  const answer = await ask(bearer === undefined ? {} : { bearer: bearer() });
  expect(answer.status).toBe(401);
  sharedWith(answer);
  expect(rows).not.toHaveBeenCalled();
});

it("opens nothing else with a part's token", async () => {
  const request = new Request(`${APP}/api/orders`, {
    headers: { authorization: `Bearer ${forPart()}` },
  });
  await expect(sdk.person(request)).rejects.toThrow(Refused);
  await expect(sdk.part(request, "on_order")).resolves.toMatchObject({
    id: "person-1",
    permissions: ["see_orders"],
  });
});

it.each([
  ["201 keys", 400, { contract: "trial-1", keys: Array(201).fill("a") }],
  ["a key that is no text", 400, { contract: "trial-1", keys: [1] }],
  ["another contract", 400, { contract: "trial-0", keys: [] }],
  ["no keys", 400, { contract: "trial-1" }],
  [
    "a body over the limit",
    413,
    { contract: "trial-1", keys: ["a".repeat(300_000)] },
  ],
])("refuses %s", async (_name, status, body) => {
  rows.mockClear();
  const answer = await ask({ bearer: forPart(), body: JSON.stringify(body) });
  expect(answer.status).toBe(status);
  sharedWith(answer);
  expect(rows).not.toHaveBeenCalled();
});

it("refuses any other method", async () => {
  rows.mockClear();
  expect((await ask({ method: "GET", bearer: forPart() })).status).toBe(405);
  expect(rows).not.toHaveBeenCalled();
});
