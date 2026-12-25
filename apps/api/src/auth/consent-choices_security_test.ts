import pg from "pg";
import { APIError } from "better-auth/api";
import { afterAll, beforeEach, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import {
  approve,
  auth,
  BASE,
  consentPageFor,
  declareApp,
  formPostHeaders,
  API,
  json,
  mcp,
  MCP,
  migrator,
  pool,
  redeem,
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
/** Set by a test: what the sign-in library's client lookup and its consent do instead. */
let lookup: (() => Promise<never>) | null;
let consentAnswer: ((given: Response) => Response) | null;
/** Answers for the library, which then writes nothing. */
let instead: (() => Response) | null;
let consentsAsked: number;
beforeEach(() => {
  lookup = null;
  consentAnswer = null;
  instead = null;
  consentsAsked = 0;
});
const breakable: typeof auth = {
  ...auth,
  api: new Proxy(auth.api, {
    get: (api, name, receiver): unknown =>
      name === "getOAuthClientPublicPrelogin" && lookup !== null
        ? lookup
        : Reflect.get(api, name, receiver),
  }),
  handler: async (request) => {
    const consent = new URL(request.url).pathname.endsWith("/oauth2/consent");
    if (consent) consentsAsked += 1;
    if (consent && instead !== null) return instead();
    const given = await auth.handler(request);
    return consent && consentAnswer !== null ? consentAnswer(given) : given;
  },
};
const app = createApp({
  pool,
  gitSha: "3b5aa24".padEnd(40, "0"),
  logger: createLogger("error"),
  auth: breakable,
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
  redirect?: string,
) {
  const { consent, page } = await consentPageFor(
    client,
    cookie,
    scope,
    resource,
    redirect,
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

const WIDER = `${SCOPE} alerts:write`;
/** Fails the audit rows of these actions from the given one on, counted from 0. */
const failing = (actions: Record<string, number>) => {
  const seen: Record<string, number> = {};
  recorded = ({ action }) => {
    const before = seen[action] ?? 0;
    seen[action] = before + 1;
    return before >= (actions[action] ?? Infinity)
      ? Promise.reject(new Error("no audit"))
      : Promise.resolve();
  };
};
/** What is left of a grant that a client could use, and what was written down of it. */
async function left({ email }: Person, client: string) {
  const { rows } = await migrator.query<Record<string, unknown>>(
    `select
        (select array_agg(c.scopes) from oauth_consent c where c.user_id=u.id and c.client_id=$2) as scopes,
        (select count(*)::int from oauth_refresh_token r where r.user_id=u.id and r.client_id=$2) as refresh_tokens,
        (select count(*)::int from verification v where v.value like '%"authorization_code"%'
          and position(u.id in v.value)>0 and position($2 in v.value)>0) as codes,
        (select count(*)::int from oauth_revocation o where o.user_id=u.id and o.client_id=$2) as revocations,
        (select array_agg(e.status order by e.id) from audit_event e
          where e.principal_id=u.id and e.action='revoke_connection') as told
      from "user" u where u.email=$1`,
    [email, client],
  );
  return rows[0];
}
const ENDED = {
  scopes: null,
  refresh_tokens: 0,
  codes: 0,
  revocations: 1,
  told: ["decided", "ok"],
};
/** A client this person connected, with the tokens it holds and what they let it do. */
async function connected() {
  const person = await signIn();
  const client = await register();
  const first = await asked(person, client);
  const answered = await first.press([
    ["app:purchasing", "ask"],
    ["app:shop", "look"],
  ]);
  expect(answered.status).toBe(303);
  // Allowed already, so the client is sent back with its code and no page.
  const { code, verifier, askedForConsent } = await approve(
    client,
    person.cookie,
    SCOPE,
  );
  expect(askedForConsent).toBe(false);
  const tokens = await json(await redeem(client, code, verifier));
  const access = String(tokens.access_token);
  expect((await mcp(access)).status).toBe(200);
  return { person, client, access };
}

it("leaves no connection where the choice of a new one cannot be stored", async () => {
  const person = await signIn();
  const client = await register();
  const { press } = await asked(person, client);
  failing({ choose_assistant_apps: 0 });
  const answered = await press([["app:purchasing", "ask"]]);
  expect(answered.status).toBe(503);
  expect(answered.headers.get("location")).toBeNull();
  const said = await answered.text();
  expect(said).toContain("The assistant is not connected.");
  expect(said).not.toContain("Nothing was approved");
  expect(await held(person, client)).toEqual({ consents: 0, choices: {} });
  expect(await left(person, client)).toEqual(ENDED);
  // Its next try is a question to the person, not a code.
  const { page } = await consentPageFor(client, person.cookie, SCOPE);
  expect(page?.status).toBe(200);
});

it("asks the provider nothing where what the answer takes away cannot be taken", async () => {
  const { person, client, access } = await connected();
  const before = await left(person, client);
  const { press } = await asked(person, client, WIDER);
  failing({ choose_assistant_apps: 0 });
  const answered = await press([["app:purchasing", "look"]]);
  expect(answered.status).toBe(503);
  expect(answered.headers.get("location")).toBeNull();
  expect(await answered.text()).toContain("Nothing was approved.");
  // As it stood: the scopes, the choices and the tokens of before, and no code.
  expect(await left(person, client)).toEqual(before);
  expect(before?.scopes).toEqual([SCOPE.split(" ")]);
  expect(await held(person, client)).toEqual({
    consents: 1,
    choices: { purchasing: "ask", shop: "look" },
  });
  expect((await mcp(access)).status).toBe(200);
});

it("ends a connection whose new choice cannot be stored once the old one was lowered", async () => {
  const { person, client, access } = await connected();
  const { press } = await asked(person, client, WIDER);
  // The lowering writes two rows, and the store after the provider the third.
  failing({ choose_assistant_apps: 2 });
  const answered = await press([["app:purchasing", "look"]]);
  expect(answered.status).toBe(503);
  expect(await answered.text()).toContain("The assistant is not connected.");
  expect(await held(person, client)).toEqual({ consents: 0, choices: {} });
  expect(await left(person, client)).toEqual(ENDED);
  expect((await mcp(access)).status).toBe(401);
});

it("takes a yes for a client whose own address holds an error, and ends one only for the provider's", async () => {
  const redirect = "https://claude.example/callback?error=none&code=mine";
  const own = async () => {
    const person = await signIn();
    const client = await register();
    await migrator.query(
      "update oauth_client set redirect_uris=$2 where client_id=$1",
      [client, [redirect]],
    );
    const { press } = await asked(person, client, SCOPE, MCP, redirect);
    return { person, client, press };
  };
  const pressed: [string, string][] = [["app:purchasing", "ask"]];
  const yes = await own();
  const answered = await yes.press(pressed);
  expect(answered.status).toBe(303);
  const sent = new URL(answered.headers.get("location") ?? "").searchParams;
  expect(sent.getAll("error")).toEqual(["none"]);
  expect(sent.get("code")).not.toBe("mine");
  expect(await held(yes.person, yes.client)).toEqual({
    consents: 1,
    choices: { purchasing: "ask" },
  });
  // Neither the client's own code nor its own error stands in for the provider's answer.
  for (const url of [
    `${redirect}&error=server_error`,
    redirect,
    redirect.replace("error=none", "error=server_error"),
    `${redirect}&code=x&error=server_error`,
  ]) {
    const no = await own();
    consentAnswer = () => Response.json({ redirect: true, url });
    const refused = await no.press(pressed);
    consentAnswer = null;
    expect(refused.status, url).toBe(503);
    expect(refused.headers.get("location"), url).toBeNull();
    expect(await left(no.person, no.client), url).toEqual(ENDED);
  }
});

it("says that it may be connected where ending it fails too, and gives no code", async () => {
  const { person, client } = await connected();
  const { press } = await asked(person, client, WIDER);
  failing({ choose_assistant_apps: 2, revoke_connection: 0 });
  const answered = await press([["app:purchasing", "look"]]);
  expect(answered.status).toBe(503);
  expect(answered.headers.get("location")).toBeNull();
  const said = await answered.text();
  expect(said).toContain("The assistant may be connected.");
  expect(said).toContain("Settings, My connected apps");
  expect(said).not.toContain("code=");
  expect(said).not.toContain("Nothing was approved");
  // What the answer took away stays taken.
  expect(await held(person, client)).toEqual({
    consents: 1,
    choices: { purchasing: "look" },
  });
});

it("asks the provider nothing where the client cannot be read", async () => {
  const { person, client } = await connected();
  const before = await left(person, client);
  const { press } = await asked(person, client, WIDER);
  // As a client's own host does it, by not answering for its document.
  lookup = () => Promise.reject(new APIError("BAD_REQUEST"));
  consentsAsked = 0;
  const answered = await press([
    ["app:purchasing", "off"],
    ["app:shop", "off"],
  ]);
  expect(answered.status).toBe(400);
  expect(answered.headers.get("location")).toBeNull();
  expect(consentsAsked).toBe(0);
  expect(await left(person, client)).toEqual(before);
});

// The provider writes its consent before the last things that can fail in it.
const FAILURES: [string, (given: Response) => Response][] = [
  ["a refusal", () => Response.json({ error: "gone" }, { status: 400 })],
  ["a slowed lookup", () => Response.json({}, { status: 429 })],
  ["an error of its own", () => new Response("no", { status: 500 })],
  ["a yes that cannot be read", () => new Response("no")],
  [
    "the address of an error page",
    () =>
      Response.json({
        redirect: true,
        url: `${BASE}/api/auth/error?error=invalid_redirect`,
      }),
  ],
  [
    "an error and a code",
    () =>
      Response.json({
        redirect: true,
        url: "https://claude.example/cb?code=x&error=server_error",
      }),
  ],
  [
    "a throw",
    () => {
      throw new Error("no code written");
    },
  ],
];
it.each(FAILURES)(
  "ends the connection where the provider answers with %s after its consent",
  async (_what, answer) => {
    const { person, client, access } = await connected();
    const { press } = await asked(person, client, WIDER);
    // Asserted below: thrown here, it would be one more failure of the provider.
    const given: number[] = [];
    consentAnswer = (real) => {
      given.push(real.status);
      return answer(real);
    };
    const answered = await press([["app:purchasing", "look"]]);
    expect(given).toEqual([200]);
    expect(answered.status).toBe(503);
    expect(answered.headers.get("location")).toBeNull();
    expect(await answered.text()).toContain("The assistant is not connected.");
    expect(await held(person, client)).toEqual({ consents: 0, choices: {} });
    expect(await left(person, client)).toEqual(ENDED);
    expect((await mcp(access)).status).toBe(401);
  },
);

it.each([401, 403, 503])(
  "leaves the connection as it was where the provider answers %i",
  async (status) => {
    const { person, client, access } = await connected();
    const { press } = await asked(person, client, WIDER);
    // As a refusal of before the consent: the scopes stay the ones of before.
    const before = await left(person, client);
    instead = () => Response.json({}, { status });
    const answered = await press([
      ["app:purchasing", "ask"],
      ["app:shop", "look"],
    ]);
    expect(answered.status).toBe(status);
    expect(answered.headers.get("location")).toBeNull();
    expect(await left(person, client)).toEqual(before);
    expect((await mcp(access)).status).toBe(200);
  },
);

it("says that it may be connected where the provider fails and ending fails too", async () => {
  const { person, client } = await connected();
  const { press } = await asked(person, client, WIDER);
  consentAnswer = () => Response.json({}, { status: 400 });
  failing({ revoke_connection: 0 });
  const answered = await press([["app:purchasing", "look"]]);
  expect(answered.status).toBe(503);
  expect(await answered.text()).toContain("The assistant may be connected.");
  // No wider than the person had it both before and now.
  expect((await held(person, client)).choices).toEqual({ purchasing: "look" });
});

it("lowers before the provider is asked and raises only after it", async () => {
  const { person, client } = await connected();
  const { press } = await asked(person, client, WIDER);
  const seen: unknown[] = [];
  recorded = async ({ action, status, assistantChoices }) => {
    if (action === "choose_assistant_apps" && status === "ok")
      seen.push([
        assistantChoices?.after,
        (await left(person, client))?.scopes,
      ]);
  };
  await press([["app:shop", "look"]]);
  expect(seen).toEqual([
    [{ shop: "look" }, [SCOPE.split(" ")]],
    [{ shop: "look" }, [WIDER.split(" ")]],
  ]);
});

it("says beside a service outside, and there alone, that it is sent what is typed", async () => {
  offered = [
    { name: "purchasing", label: "Purchasing", asks: true },
    { name: "shop", label: "The shop", asks: false, sends_out: true },
  ];
  const { text } = await asked(await signIn(), await register());
  const plain = text.replaceAll(/\s+/gu, " ");
  expect(plain.match(/Look also sends[^<]*/gu)).toEqual([
    "Look also sends what the assistant types to The shop. ",
  ]);
  expect(text).toContain('aria-describedby="sends-shop"');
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
