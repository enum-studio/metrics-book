import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import file from "../vectors.json" with { type: "json" };
import { metricsBook, need, type Person, Refused } from "./server.js";

// The keys are served over real HTTP, as a stack serves them. The clock is the
// machine's own: the vectors were made to need no other.
const extra = generateKeyPairSync("ed25519");
const KEYS = {
  keys: [
    ...file.keys.keys,
    {
      ...extra.publicKey.export({ format: "jwk" }),
      kid: "made-here",
      alg: "EdDSA",
    },
  ],
};
let answer: { status: number; body: string; location?: string };
let asked = 0;
let server: Server;
let keys: string;
beforeAll(async () => {
  server = createServer((_request, response) => {
    asked += 1;
    response.writeHead(answer.status, {
      "Content-Type": "application/json",
      ...(answer.location !== undefined && { Location: answer.location }),
    });
    response.end(answer.body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  keys = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/keys`;
});
beforeEach(() => {
  answer = { status: 200, body: JSON.stringify(KEYS) };
  asked = 0;
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  server.close();
});

const check = () =>
  metricsBook({ stack: file.stack, origin: file.origin, keys });
const carrying = (token: string) =>
  new Request(`${file.origin}/api/orders`, {
    headers: { Authorization: `Bearer ${token}` },
  });
const refusal = async (asking: Promise<Person>) => {
  const error: unknown = await asking.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof Refused)) throw new Error("it was not refused");
  return error;
};

it.each(file.vectors.filter(({ valid }) => valid))(
  "accepts: $name",
  async ({ parts, person }) => {
    await expect(check().person(carrying(parts.join(".")))).resolves.toEqual(
      person,
    );
  },
);

it.each(file.vectors.filter(({ valid }) => !valid))(
  "refuses: $name",
  async ({ parts }) => {
    const refused = await refusal(check().person(carrying(parts.join("."))));
    expect(refused.status).toBe(401);
    expect(refused.body.error).toBe("invalid_token");
  },
);

const NAMED = [
  "valid",
  "expired",
  "made for another app",
  "from another issuer",
  "an access token's type",
  "signed with another key",
  "alg none",
  "missing claim permissions",
  "made for something else than an app",
  "a permission that is no text",
  "an expiry written as text",
  "an email address that is no text",
];
it("keeps a vector for each way a token is wrong", () => {
  expect(file.vectors.map(({ name }) => name)).toEqual(
    expect.arrayContaining(NAMED),
  );
});

const now = () => Math.floor(Date.now() / 1000);
const signedNow = (claims: Record<string, unknown>) => {
  const good = file.vectors[0]?.parts[1] ?? "";
  const encoded = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const text = [
    { alg: "EdDSA", typ: "mb-app+jwt", kid: "made-here" },
    {
      ...(JSON.parse(Buffer.from(good, "base64url").toString()) as object),
      ...claims,
    },
  ]
    .map(encoded)
    .join(".");
  return `${text}.${sign(null, Buffer.from(text), extra.privateKey).toString("base64url")}`;
};
const GUEST = {
  use: "guest",
  sub: "guest:3f0e6f43-1f3f-4a57-9d2c-0d7a3c1d5b11",
  email: "",
  name: "Guest",
  permissions: ["see_orders"],
  attributes: {},
};
it("refuses a guest of an open demo to an app that does not say it takes any", async () => {
  const guest = carrying(signedNow(GUEST));
  const refused = await refusal(check().person(guest));
  expect(refused.body.error).toBe("invalid_token");
  // An app that is told of guests knows one from a person.
  const open = metricsBook({
    stack: file.stack,
    origin: file.origin,
    keys,
    guests: true,
  });
  const who = await open.person(guest);
  expect(who).toMatchObject({ id: GUEST.sub, guest: true, email: "" });
  need(who, "see_orders");
  expect(() => {
    need(who, "edit_orders");
  }).toThrow(Refused);
  expect(await open.person(carrying(signedNow({})))).not.toHaveProperty(
    "guest",
  );
  // Neither kind passes as the other.
  await refusal(open.person(carrying(signedNow({ ...GUEST, use: "app" }))));
  await refusal(open.person(carrying(signedNow({ use: "guest" }))));
  // No part and no session, in the header or as the cookie.
  await refusal(open.part(guest, "on_order"));
  const session = await open.session(
    new Request(`${file.origin}/metrics-book/session`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${signedNow(GUEST)}`,
        Origin: file.origin,
      },
    }),
  );
  expect(session.status).toBe(401);
  expect(session.headers.get("set-cookie")).toBeNull();
  await refusal(
    open.person(
      new Request(file.origin, {
        headers: { Cookie: `__Host-mb_app=${signedNow(GUEST)}` },
      }),
    ),
  );
});

it("lets a token outlive itself by 30 seconds and no more", async () => {
  const { person } = check();
  await expect(
    person(carrying(signedNow({ iat: now() - 80, exp: now() - 20 }))),
  ).resolves.toMatchObject({ id: "person-1" });
  await refusal(
    person(carrying(signedNow({ iat: now() - 91, exp: now() - 31 }))),
  );
});

it.each([
  ["nothing", undefined],
  ["another scheme", "Basic YTpi"],
  ["an empty token", "Bearer "],
  ["two tokens", "Bearer a.b.c, Bearer a.b.c"],
])("refuses a request that carries %s, and reads no key", async (_, value) => {
  const headers = new Headers();
  if (value !== undefined) headers.set("Authorization", value);
  const refused = await refusal(check().person({ headers }));
  expect(refused.status).toBe(401);
  expect(asked).toBe(0);
});

it("reads the headers of a Node request", async () => {
  const token = file.vectors[0]?.parts.join(".") ?? "";
  await expect(
    check().person({ headers: { authorization: `Bearer ${token}` } }),
  ).resolves.toMatchObject({ id: "person-1" });
});

it("reads the keys once, whatever keys the tokens name", async () => {
  const { person } = check();
  const unknown = file.vectors.find(
    ({ name }) => name === "names a key nobody serves",
  );
  const token = unknown?.parts.join(".") ?? "";
  for (let turn = 0; turn < 5; turn += 1)
    await refusal(person(carrying(token)));
  expect(asked).toBe(1);
});

it.each([
  ["an error", { status: 500, body: "{}" }],
  ["no JSON", { status: 200, body: "<html>" }],
  ["no keys", { status: 200, body: "{}" }],
  [
    "a redirect",
    { status: 302, body: "", location: "https://keys.example.org/" },
  ],
])("lets nobody in while the key address answers %s", async (_, given) => {
  answer = given;
  const token = file.vectors[0]?.parts.join(".") ?? "";
  const refused = await refusal(check().person(carrying(token)));
  expect(refused.status).toBe(503);
  expect(refused.body.error).toBe("keys_unavailable");
});

it("asks once in five seconds while the keys cannot be read, and lets nobody in", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.advanceTimersByTime(60_000);
  const { person } = check();
  const good = file.vectors[0]?.parts.join(".") ?? "";
  answer = { status: 500, body: "{}" };
  for (let turn = 0; turn < 5; turn += 1)
    expect((await refusal(person(carrying(good)))).status).toBe(503);
  expect(asked).toBe(1);

  // The keys are back. The answer is still no until it asks for them again.
  answer = { status: 200, body: JSON.stringify(KEYS) };
  vi.advanceTimersByTime(4_999);
  expect((await refusal(person(carrying(good)))).status).toBe(503);
  expect(asked).toBe(1);
  vi.advanceTimersByTime(1);
  await expect(person(carrying(good))).resolves.toMatchObject({
    id: "person-1",
  });
  expect(asked).toBe(2);
});

it("does not wait longer because someone was refused just as the wait ended", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const good = file.vectors[0]?.parts.join(".") ?? "";
  // The wait ends at every possible moment of a refusal that is under way.
  for (let turns = 0; turns < 40; turns += 1) {
    vi.advanceTimersByTime(60_000);
    const { person } = check();
    answer = { status: 500, body: "{}" };
    await refusal(person(carrying(good)));
    vi.advanceTimersByTime(4_999);
    const late = person(carrying(good)).catch(() => undefined);
    for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
    answer = { status: 200, body: JSON.stringify(KEYS) };
    vi.advanceTimersByTime(1);
    await late;
    await expect(person(carrying(good))).resolves.toMatchObject({
      id: "person-1",
    });
  }
});

it("still lets in who it knows the key of while a new read fails", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.now() });
  vi.advanceTimersByTime(60_000);
  const { person } = check();
  const good = file.vectors[0]?.parts.join(".") ?? "";
  const unknown =
    file.vectors
      .find(({ name }) => name === "names a key nobody serves")
      ?.parts.join(".") ?? "";
  await person(carrying(good));
  vi.advanceTimersByTime(31_000);
  answer = { status: 500, body: "{}" };
  for (let turn = 0; turn < 3; turn += 1) {
    expect((await refusal(person(carrying(unknown)))).status).toBe(503);
    await expect(person(carrying(good))).resolves.toMatchObject({
      id: "person-1",
    });
  }
  expect(asked).toBe(2);
});

it.each([
  "https://metrics.example.com/",
  "https://metrics.example.com/app",
  "http://metrics.example.com",
  "https://Metrics.example.com",
  "metrics.example.com",
  "",
])("does not start for the address %j", (stack) => {
  expect(() => metricsBook({ stack, origin: file.origin })).toThrow(/^stack /u);
  expect(() => metricsBook({ stack: file.stack, origin: stack })).toThrow(
    /^origin /u,
  );
});
it("reads no keys in the clear over a network", () => {
  expect(() =>
    metricsBook({
      stack: file.stack,
      origin: file.origin,
      keys: "http://keys.example.com/jwks",
    }),
  ).toThrow(/keys/u);
});

it("refuses a permission the person lacks, in one standard answer", async () => {
  const person: Person = {
    id: "person-1",
    email: "",
    name: "",
    permissions: ["see_orders"],
    attributes: {},
    visit: "visit-1",
  };
  need(person, "see_orders");
  for (const name of ["edit_orders", "see_order", "toString", ""]) {
    let refused: unknown;
    try {
      need(person, name);
    } catch (error) {
      refused = error;
    }
    if (!(refused instanceof Refused)) throw new Error("it was not refused");
    const response = refused.response();
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "missing_permission",
      message: `You can't do this. Ask an administrator for: ${name}.`,
      permission: name,
    });
  }
});
