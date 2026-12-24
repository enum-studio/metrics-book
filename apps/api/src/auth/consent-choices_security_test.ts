import pg from "pg";
import { afterAll, beforeEach, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import {
  auth,
  BASE,
  consentPageFor,
  declareApp,
  formPostHeaders,
  API,
  json,
  MCP,
  migrator,
  pool,
  register,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { createApp } from "../app.js";
import { type AuditEvent, createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import {
  choicesOf,
  createAssistantChoices,
} from "../services/assistant-choices.js";
import type { Switch } from "../services/assistant-tools.js";

// The page a person connects an assistant on also says what it may do in each of their
// apps. A page can be old and a form anybody's, so the answer is checked against the
// person and the files again, and stored only once the provider took it.

const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(writer, pool);
afterAll(() => writer.end());

let offered: Switch[];
let recorded: (event: AuditEvent) => Promise<unknown>;
beforeEach(() => {
  offered = [
    { name: "purchasing", label: "Purchasing", asks: true },
    { name: "shop", label: "<b>The shop</b>", asks: false },
  ];
  recorded = () => Promise.resolve();
});
const app = createApp({
  pool,
  gitSha: "3b5aa24".padEnd(40, "0"),
  logger: createLogger("error"),
  auth,
  assistantChoices: createAssistantChoices({
    pool,
    audit: {
      ...audit,
      record: async (event: AuditEvent) => {
        await recorded(event);
        return audit.record(event);
      },
    },
    access: {
      tools: [],
      labelOf: (name) => name,
      verdicts: () => Promise.resolve([]),
      switches: () => Promise.resolve(offered),
    },
  }),
});

const SCOPE = "metrics:read offline_access apps:use";
type Person = Awaited<ReturnType<typeof signIn>>;
/** The page as this app draws it, and an answer to it. */
async function asked(
  { cookie }: Person,
  client: string,
  scope = SCOPE,
  resource = MCP,
) {
  const { consent, page } = await consentPageFor(
    client,
    cookie,
    scope,
    resource,
  );
  if (page === undefined) throw new Error("The person was not asked");
  const shown = await send(
    `/consent${consent.search}`,
    { headers: { cookie } },
    undefined,
    app,
  );
  expect(shown.status).toBe(200);
  return {
    text: await shown.text(),
    press: (fields: [string, string][], decision = "allow", query?: string) =>
      send(
        "/consent",
        {
          method: "POST",
          headers: {
            cookie,
            ...formPostHeaders(page),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams([
            ...fields,
            ["oauth_query", query ?? consent.search.slice(1)],
            ["decision", decision],
          ]).toString(),
        },
        undefined,
        app,
      ),
  };
}
async function held({ email }: Person, client: string) {
  const { rows } = await migrator.query<{ id: string; consents: number }>(
    `select u.id,(select count(*)::int from oauth_consent c
        where c.user_id=u.id and c.client_id=$2) as consents
      from "user" u where u.email=$1`,
    [email, client],
  );
  const [person] = rows;
  if (!person) throw new Error("Missing person");
  return {
    consents: person.consents,
    choices: Object.fromEntries(
      await choicesOf(pool, { personId: person.id, clientId: client }),
    ),
  };
}
const radio = (text: string, name: string) =>
  [...text.matchAll(/<input[^>]*type="radio"[^>]*>/gsu)]
    .map(([input]) => input)
    .filter((input) => input.includes(`name="app:${name}"`))
    .map((input) => [
      /value="([a-z]+)"/u.exec(input)?.[1],
      /\schecked\s/u.test(input),
    ]);

it("offers each app Off, and asking only where the app has something that asks", async () => {
  const person = await signIn();
  const { text, press } = await asked(person, await register());
  expect(radio(text, "purchasing")).toEqual([
    ["off", true],
    ["look", false],
    ["ask", false],
  ]);
  expect(radio(text, "shop")).toEqual([
    ["off", true],
    ["look", false],
  ]);
  expect(text).not.toContain("<b>The shop</b>");
  expect(text).not.toContain("<script");
  const [before = "", rest = ""] = text.split("<details");
  const inView = before + (rest.split("</details>")[1] ?? "");
  for (const always of [
    "Not owned or operated by",
    "see the names of the",
    "<strong>claude.example</strong>",
    "(name not checked)",
    "nobody has checked who runs it",
  ])
    expect(inView).toContain(always);
  expect((await press([])).status).toBe(303);
});

it("stores what was pressed once the provider took the answer, and shows it next time", async () => {
  const person = await signIn();
  const client = await register();
  const first = await asked(person, client);
  const answered = await first.press([
    ["app:purchasing", "ask"],
    ["app:shop", "look"],
  ]);
  expect(answered.status).toBe(303);
  expect(answered.headers.get("location")).toContain("code=");
  expect(await held(person, client)).toEqual({
    consents: 1,
    choices: { purchasing: "ask", shop: "look" },
  });

  // Asked again, for more: what stands is shown, and the new answer replaces it whole.
  const again = await asked(person, client, `${SCOPE} alerts:write`);
  expect(radio(again.text, "purchasing")).toContainEqual(["ask", true]);
  expect(radio(again.text, "shop")).toContainEqual(["look", true]);
  expect((await again.press([["app:shop", "off"]])).status).toBe(303);
  expect((await held(person, client)).choices).toEqual({});
});

it("shows Look where an app asked for no longer has anything that asks", async () => {
  const person = await signIn();
  const client = await register();
  await (await asked(person, client)).press([["app:purchasing", "ask"]]);
  offered = [{ name: "purchasing", label: "Purchasing", asks: false }];
  const { text } = await asked(person, client, `${SCOPE} alerts:write`);
  expect(radio(text, "purchasing")).toEqual([
    ["off", false],
    ["look", true],
  ]);
});

it("refuses the whole answer for one forged app, level or second value", async () => {
  const person = await signIn();
  const client = await register();
  const { press } = await asked(person, client);
  const good: [string, string] = ["app:purchasing", "look"];
  for (const forged of [
    [good, ["app:payroll", "look"]],
    [good, ["app:payroll", "off"]],
    [good, ["app:shop", "ask"]],
    [good, ["app:shop", "run"]],
    [good, ["app:shop", ""]],
    [good, ["app:__proto__", "look"]],
    [good, ["app:", "look"]],
    [good, ["app:purchasing", "ask"]],
  ] as [string, string][][]) {
    const answered = await press(forged);
    expect(answered.status, JSON.stringify(forged)).toBe(400);
    expect(await json(answered)).toMatchObject({
      error: "assistants.choice_refused",
    });
    expect(answered.headers.get("location")).toBeNull();
  }
  expect(await held(person, client)).toEqual({ consents: 0, choices: {} });
});

it("stores nothing for Deny, nor for an answer the provider refuses", async () => {
  const person = await signIn();
  const client = await register();
  const { press } = await asked(person, client);
  const pressed: [string, string][] = [["app:purchasing", "ask"]];
  const unsigned = await press(
    pressed,
    "allow",
    "client_id=x&redirect_uri=https%3A%2F%2Fevil.example&scope=apps:use",
  );
  expect(unsigned.status).toBeGreaterThanOrEqual(400);
  expect(unsigned.headers.get("location")).toBeNull();
  expect((await press(pressed, "deny")).headers.get("location")).toContain(
    "error=access_denied",
  );
  expect(await held(person, client)).toEqual({ consents: 0, choices: {} });
});

it("gives the client no code where the choice cannot be stored", async () => {
  const person = await signIn();
  const client = await register();
  const { press } = await asked(person, client);
  recorded = ({ action }) =>
    action === "choose_assistant_apps"
      ? Promise.reject(new Error("no audit"))
      : Promise.resolve();
  const answered = await press([["app:purchasing", "ask"]]);
  expect(answered.status).toBe(503);
  expect(answered.headers.get("location")).toBeNull();
  expect(await answered.text()).not.toContain("code=");
  expect((await held(person, client)).choices).toEqual({});
});

it("offers no app to a client that does not ask, and an answer without it ends what stood", async () => {
  const person = await signIn();
  const client = await register();
  await (await asked(person, client)).press([["app:purchasing", "ask"]]);
  const plain = "metrics:read offline_access questions:write";
  const { text, press } = await asked(person, client, plain);
  expect(text).not.toContain("Your apps");
  expect(text).not.toContain('type="radio"');
  expect((await press([["app:purchasing", "ask"]])).status).toBe(400);
  expect((await press([])).status).toBe(303);
  expect((await held(person, client)).choices).toEqual({});
});

it("offers a declared app of the project nothing", async () => {
  const person = await signIn();
  const { client } = await declareApp();
  const { text } = await asked(
    person,
    client,
    "metrics:read offline_access",
    API,
  );
  expect(text).not.toContain("Your apps");
  expect(text).toContain("The people who run");
});

it("takes no answer from another site's form", async () => {
  const person = await signIn();
  const client = await register();
  const { consent } = await consentPageFor(client, person.cookie, SCOPE);
  for (const headers of [
    { origin: "https://evil.example" },
    { origin: BASE, "sec-fetch-site": "cross-site" },
  ]) {
    const refused = await send(
      "/consent",
      {
        method: "POST",
        headers: {
          cookie: person.cookie,
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        } as Record<string, string>,
        body: new URLSearchParams({
          oauth_query: consent.search.slice(1),
          decision: "allow",
          "app:purchasing": "ask",
        }).toString(),
      },
      undefined,
      app,
    );
    expect(refused.status).toBe(403);
  }
  expect(await held(person, client)).toEqual({ consents: 0, choices: {} });
});
