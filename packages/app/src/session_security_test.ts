import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import file from "../vectors.json" with { type: "json" };
import { CallRefused, connect } from "./browser.js";
import { metricsBook, type Person, Refused } from "./server.js";

// An app with a session of its own: the page, a browser with its cookies and the
// app's server, joined by a `fetch` that does what a browser does. The keys come
// through it too. The clock is set by each test, and nothing sleeps.
const STACK = file.stack;
const APP = file.origin;
const SIBLING = "https://other.example.com";
const PATH = "/metrics-book/session";
const START = Date.parse("2027-01-04T09:00:00Z");
const NAME = "__Host-mb_app";

const pair = generateKeyPairSync("ed25519");
const KEYS = {
  keys: [
    ...file.keys.keys,
    {
      ...pair.publicKey.export({ format: "jwk" }),
      kid: "made-here",
      alg: "EdDSA",
    },
  ],
};
const now = () => Math.floor(Date.now() / 1000);
const claimsOf = (part: string | undefined) =>
  JSON.parse(Buffer.from(part ?? "", "base64url").toString()) as object;
/** A token as Metrics Book signs one now, with these claims in place of its own. */
const signed = (claims: Record<string, unknown> = {}) => {
  const text = [
    { alg: "EdDSA", typ: "mb-app+jwt", kid: "made-here" },
    {
      ...claimsOf(file.vectors[0]?.parts[1]),
      iat: now(),
      exp: now() + 60,
      ...claims,
    },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return `${text}.${sign(null, Buffer.from(text), pair.privateKey).toString("base64url")}`;
};

let keysDown: boolean;
let jar: { value: string; until: number } | undefined;
/** Whether this browser keeps a cookie of a frame. */
let keeps: boolean;
let sent: { method: string; keepalive: boolean; known: string | null }[];
/** What the app's server does with a call to the session's path. */
let answering: (request: Request) => Promise<Response>;
const inJar = () =>
  jar !== undefined && Date.now() < jar.until ? jar : undefined;

const browser = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname === "/api/auth/jwks")
    return keysDown
      ? new Response("", { status: 500 })
      : Response.json(KEYS, { status: 200 });
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  sent.push({
    method,
    keepalive: init?.keepalive === true,
    known: headers.get("mb-person"),
  });
  const held = inJar();
  if (held !== undefined) headers.set("Cookie", `${NAME}=${held.value}`);
  if (method !== "GET") headers.set("Origin", APP);
  const signal = init?.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  // What comes after the call was given up is not heard, its cookie neither.
  const response = await Promise.race([
    answering(new Request(url, { method, headers })),
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
    }),
  ]);
  const [, value, age] =
    /^__Host-mb_app=([^;]*);.* Max-Age=(-?\d+);/u.exec(
      response.headers.get("set-cookie") ?? "",
    ) ?? [];
  if (value !== undefined && keeps)
    jar = { value, until: Date.now() + Number(age) * 1000 };
  return response;
};

let app: ReturnType<typeof metricsBook>;
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    now: START,
  });
  keysDown = false;
  jar = undefined;
  keeps = true;
  sent = [];
  app = metricsBook({ stack: STACK, origin: APP });
  answering = (request) => app.session(request);
  vi.stubGlobal("fetch", vi.fn(browser));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Sent = {
  method?: string;
  origin?: string;
  cookie?: string;
  token?: string;
  more?: Record<string, string>;
};
const request = ({ method = "GET", origin, cookie, token, more }: Sent) =>
  new Request(`${APP}${PATH}`, {
    method,
    headers: {
      ...(origin !== undefined && { Origin: origin }),
      ...(cookie !== undefined && { Cookie: `theme=dark; ${NAME}=${cookie}` }),
      ...(token !== undefined && { Authorization: `Bearer ${token}` }),
      ...more,
    },
  });
const refusal = async (asking: Promise<unknown>) => {
  const error: unknown = await asking.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof Refused) && !(error instanceof CallRefused))
    throw new Error("it was not refused", { cause: error });
  return error;
};

describe("the app's server", () => {
  it.each(file.cookies)(
    "holds the cookie to its rules: $name",
    async ({ valid, now: at, method, origin, sent, authorization }) => {
      vi.setSystemTime(at * 1000);
      // As Node has them: a web Request takes no U+FEFF in a header.
      const asking = app.person({
        method,
        headers: {
          ...(origin !== null && { origin }),
          cookie: sent
            .map(({ name, parts }) => `${name}=${parts.join(".")}`)
            .join("; "),
          ...(authorization !== undefined && {
            authorization: `Bearer ${authorization.join(".")}`,
          }),
        },
      });
      if (valid)
        await expect(asking).resolves.toMatchObject({ id: "person-1" });
      else expect(await refusal(asking)).toMatchObject({ status: 401 });
    },
  );

  it.each(["\u00a0", "\ufeff", "\u2000", "\u0085", "\v", "\f"])(
    "takes a cookie that a sibling host named with %j before it for no cookie at all",
    async (before) => {
      const planted = `${before}${NAME}=${signed({ sub: "person-2" })}`;
      const own = `${NAME}=${signed()}`;
      const asking = (cookie: string) =>
        app.person({ method: "GET", headers: { cookie } });
      expect(await refusal(asking(planted))).toMatchObject({ status: 401 });
      // Nor does it lock the person out as a second one.
      for (const cookie of [`${own}; ${planted}`, `${planted};\t${own}`])
        await expect(asking(cookie)).resolves.toMatchObject({ id: "person-1" });
    },
  );

  it("sets the token itself, for its own host alone, and for no longer than 90 seconds after it was made", async () => {
    const trade = async (token: string) => {
      const response = await app.session(
        request({ method: "POST", origin: APP, token }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect([...response.headers.keys()].sort()).toEqual([
        "cache-control",
        "content-type",
        "set-cookie",
      ]);
      expect(await response.json()).toEqual({ person: "person-1" });
      return response.headers.get("set-cookie");
    };
    const token = signed();
    expect(await trade(token)).toBe(
      `${NAME}=${token}; Path=/; Max-Age=90; HttpOnly; Secure; SameSite=None; Partitioned`,
    );
    // An older token has less left, and a server whose clock is behind adds nothing.
    for (const [age, seconds] of [
      [30, 60],
      [50, 40],
      [89, 1],
      [-20, 90],
    ] as const)
      expect(
        await trade(signed({ iat: now() - age, exp: now() - age + 60 })),
      ).toContain(`Max-Age=${String(seconds)};`);
  });

  it.each<[string, () => Sent]>([
    ["a part's token", () => ({ token: signed({ use: "part:on_order" }) })],
    ["another app's token", () => ({ token: signed({ aud: SIBLING }) })],
    ["another stack's token", () => ({ token: signed({ iss: SIBLING }) })],
    ["a token that is over", () => ({ token: signed({ exp: now() - 31 }) })],
    ["a feed's token", () => ({ token: "a-feeds-token" })],
    [
      "a signed operation",
      () => ({ more: { "webhook-id": "1", "webhook-signature": "v1,x" } }),
    ],
    [
      "the cookie alone, which would renew itself",
      () => ({ cookie: signed() }),
    ],
    ["a page that names no Origin", () => ({ token: signed(), origin: "" })],
    ["a sibling host", () => ({ token: signed(), origin: SIBLING })],
    ["Metrics Book's own page", () => ({ token: signed(), origin: STACK })],
  ])("trades nothing for %s", async (_, what) => {
    const { origin = APP, ...rest } = what();
    const response = await app.session(
      request({ method: "POST", ...rest, ...(origin !== "" && { origin }) }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("drops the cookie for the app's own page alone, and says whose it is", async () => {
    const cookie = signed();
    for (const origin of [SIBLING, undefined]) {
      const refused = await app.session(
        request({
          method: "DELETE",
          cookie,
          ...(origin !== undefined && { origin }),
        }),
      );
      expect(refused.status).toBe(401);
      expect(refused.headers.get("set-cookie")).toBeNull();
    }
    const dropped = await app.session(
      request({ method: "DELETE", origin: APP, cookie }),
    );
    expect(dropped.headers.get("set-cookie")).toBe(
      `${NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`,
    );

    const whose = async (what: Sent) =>
      ((await (await app.session(request(what))).json()) as { person: unknown })
        .person;
    expect(await whose({ cookie })).toBe("person-1");
    expect(await whose({})).toBeNull();
    // The token says nothing here: the page asks whether the cookie came back.
    expect(await whose({ token: signed() })).toBeNull();
    expect(
      await whose({ cookie: signed({ use: "part:on_order" }) }),
    ).toBeNull();
    expect(
      (await app.session(request({ method: "PUT", origin: APP }))).status,
    ).toBe(405);
    // Not known is not nobody.
    keysDown = true;
    app = metricsBook({ stack: STACK, origin: APP });
    expect((await app.session(request({ cookie }))).status).toBe(503);
  });

  it("leaves the cookie to who came after the person a page knew", async () => {
    const drop = async (known: string, cookie?: string) => {
      const answer = await app.session(
        request({
          method: "DELETE",
          origin: APP,
          ...(cookie !== undefined && { cookie }),
          more: { "Mb-Person": encodeURIComponent(known) },
        }),
      );
      return [answer.headers.has("set-cookie"), await answer.json()];
    };
    const other = signed({ sub: "person/2 æ" });
    expect(await drop("person-1", other)).toEqual([
      false,
      { person: "person/2 æ" },
    ]);
    expect(await drop("person/2 æ", other)).toEqual([true, { person: null }]);
    // One that is nobody's any more goes, and so does one nobody can judge now.
    const over = signed({ sub: "person-2", iat: now() - 90, exp: now() - 30 });
    expect(await drop("person-1", over)).toEqual([true, { person: null }]);
    expect(await drop("person-1")).toEqual([true, { person: null }]);
    keysDown = true;
    app = metricsBook({ stack: STACK, origin: APP });
    expect(await drop("person-1", other)).toEqual([true, { person: null }]);
  });

  it("answers a request of Node's own server at the session's path", async () => {
    const token = signed();
    const headers = { origin: APP, authorization: `Bearer ${token}` };
    const traded = await app.session({ method: "POST", headers });
    expect(traded.headers.get("set-cookie")).toContain(`${NAME}=${token};`);
    // Without its method it is no call of the page's.
    expect((await app.session({ headers })).status).toBe(405);
  });

  it("never falls back to the cookie, and takes two of them for none", async () => {
    const cookie = signed();
    for (const Authorization of ["", "Basic YTpi", "Bearer a.b.c"])
      expect(
        await refusal(app.person(request({ cookie, more: { Authorization } }))),
      ).toMatchObject({ status: 401 });
    expect(
      await refusal(
        app.person(
          request({ more: { Cookie: `${NAME}=${cookie}; ${NAME}=${cookie}` } }),
        ),
      ),
    ).toMatchObject({ status: 401 });
    // One that is over is nobody's, so it refuses no one else's token.
    const over = signed({ sub: "person-2", iat: now() - 120, exp: now() - 60 });
    await expect(
      app.person(request({ cookie: over, token: signed() })),
    ).resolves.toMatchObject({ id: "person-1" });
  });

  it("takes the cookie for a whole app, and for no part", async () => {
    const cookie = signed({ use: "part:on_order" });
    expect(
      await refusal(app.part(request({ cookie }), "on_order")),
    ).toMatchObject({ status: 401 });
    const answer = await app.provides(
      request({ method: "POST", origin: STACK, cookie }),
      "on_order",
      () => ({}),
    );
    expect(answer.status).toBe(401);
  });

  it("counts an upgrade, and a request whose method it is not told, as a change", async () => {
    const cookie = signed();
    const upgrade = { Upgrade: "websocket" };
    expect(
      await refusal(app.person(request({ cookie, more: upgrade }))),
    ).toMatchObject({ status: 401 });
    await expect(
      app.person(request({ cookie, origin: APP, more: upgrade })),
    ).resolves.toMatchObject({ id: "person-1" });
    // As Node has them.
    const headers = { cookie: `${NAME}=${cookie}` };
    await expect(app.person({ method: "GET", headers })).resolves.toMatchObject(
      {
        id: "person-1",
      },
    );
    expect(await refusal(app.person({ headers }))).toMatchObject({
      status: 401,
    });
  });
});

const TOKEN_REFUSED = [
  "app_not_found",
  "unauthorized",
  "forbidden",
  "app_changed",
  "apps.paused",
  "disconnected",
];

describe("the app's page", () => {
  /** What Metrics Book says to a page that asks for a token. */
  let shell: {
    person: string;
    permissions: string[];
    /** The page is a view on a page of the project. */
    view?: boolean;
    refuses?: string;
    silent?: boolean;
  };
  let asked: number;
  let ports: MessagePort[];
  let page: EventTarget;
  let screen: EventTarget & { visibilityState: string; focused: boolean };
  let stored: Map<string, string>;
  let reloads: number;

  beforeEach(() => {
    shell = { person: "person-1", permissions: ["see_orders"] };
    asked = 0;
    ports = [];
    reloads = 0;
    stored = new Map();
    const parent = { postMessage: () => undefined };
    page = Object.assign(new EventTarget(), { parent });
    screen = Object.assign(new EventTarget(), {
      readyState: "interactive",
      visibilityState: "visible",
      focused: false,
      hasFocus: () => screen.focused,
    });
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", screen);
    vi.stubGlobal(
      "location",
      Object.assign(new URL(`${APP}/orders`), {
        reload: () => {
          reloads += 1;
        },
      }),
    );
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
  });
  afterEach(() => {
    for (const port of ports) port.close();
  });

  // A signature is checked on another thread, so a busy machine takes many turns for it:
  // both go by the real clock, which these tests leave alone.
  const turnsFor = async (ms: number, done: () => boolean) => {
    const end = performance.now() + ms;
    while (!done() && performance.now() < end)
      await new Promise((resolve) => setImmediate(resolve));
  };
  /** Waits for what crosses a port or is checked. */
  const until = async (done: () => boolean) => {
    await turnsFor(4000, done);
    expect(done()).toBe(true);
  };
  /** Lets whatever is under way end, where nothing says that it did. */
  const settle = async () => {
    for (let turn = 0; turn < 200; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    await turnsFor(25, () => false);
  };

  /** The page as the frame loads it, with Metrics Book's end of its port. */
  async function load(draws?: string) {
    const drawnFor = draws ?? (await drawn())?.id;
    const mb = connect({ stack: STACK });
    const { port1, port2 } = new MessageChannel();
    ports.push(port1, port2);
    port1.onmessage = ({
      data,
    }: MessageEvent<{ id: number; call: string }>) => {
      const { person: sub, permissions, view = false, silent } = shell;
      const use = view ? "part:order_timeline" : "app";
      if (data.call === "actions") {
        port1.postMessage(
          view
            ? {
                id: data.id,
                ok: false,
                error: { code: "not_available", message: "No actions." },
              }
            : { id: data.id, ok: true, value: [] },
        );
        return;
      }
      asked += 1;
      if (silent === true) return;
      const { refuses } = shell;
      port1.postMessage(
        refuses === undefined
          ? {
              id: data.id,
              ok: true,
              value: { token: signed({ sub, permissions, use }) },
            }
          : {
              id: data.id,
              ok: false,
              error: { code: refuses, message: "No." },
            },
      );
    };
    page.dispatchEvent(
      Object.assign(new Event("message"), {
        source: (page as unknown as Window).parent,
        origin: STACK,
        ports: [port2],
        data: { type: "mb.port", contract: "trial-1", permissions: [] },
      }),
    );
    return {
      mb,
      start: () => mb.session(PATH, { drawnFor }),
      tell: (event: string) => port1.postMessage({ event, value: true }),
    };
  }
  /** Opened as a person does: the first page is drawn for nobody and loads again. */
  async function open() {
    void (await load()).start();
    await until(() => reloads === 1);
    const loaded = await load();
    await expect(loaded.start()).resolves.toEqual({ held: true });
    expect(reloads).toBe(1);
    // The one behind the page that is shown.
    await until(() => posts() === 2);
    await settle();
    asked = 0;
    sent = [];
    return loaded;
  }
  /** Who the app's server draws a page for, as a link of the page asks. */
  const drawn = async (): Promise<Person | undefined> => {
    const held = inJar();
    return held === undefined
      ? undefined
      : app.person(request({ cookie: held.value })).catch(() => undefined);
  };
  const methods = () => sent.map(({ method }) => method);
  const posts = () => methods().filter((method) => method === "POST").length;

  it("trades a new token every 45 seconds, and what the person holds is the newest one's", async () => {
    await open();
    expect((await drawn())?.permissions).toEqual(["see_orders"]);
    shell.permissions = ["see_orders", "edit_orders"];
    await vi.advanceTimersByTimeAsync(44_999);
    await settle();
    expect(asked).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => methods().includes("POST"));
    await settle();
    expect((await drawn())?.permissions).toEqual(["see_orders", "edit_orders"]);
    shell.permissions = [];
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => asked === 2);
    await settle();
    expect((await drawn())?.permissions).toEqual([]);
    expect(reloads).toBe(1);
  });

  it.each(TOKEN_REFUSED)(
    "drops the cookie at the first token refused as %s, and asks for no other",
    async (code) => {
      await open();
      shell.refuses = code;
      await vi.advanceTimersByTimeAsync(45_000);
      await until(() => methods().includes("DELETE"));
      await until(() => inJar() === undefined);
      expect(await drawn()).toBeUndefined();
      expect(asked).toBe(1);
      await vi.advanceTimersByTimeAsync(600_000);
      await settle();
      expect(asked).toBe(1);
      // The person comes back to the page: one more try, and here it passes.
      delete shell.refuses;
      screen.dispatchEvent(new Event("visibilitychange"));
      await until(() => methods().includes("POST"));
      await settle();
      expect(await drawn()).toMatchObject({ id: "person-1" });
    },
  );

  it.each(["unavailable", "rate_limited", "unreachable"])(
    "tries again soon after %s, and is over in two minutes all the same",
    async (code) => {
      await open();
      shell.refuses = code;
      await vi.advanceTimersByTimeAsync(45_000);
      await until(() => asked === 1);
      await settle();
      expect(await drawn()).toMatchObject({ id: "person-1" });
      for (let tries = 2; tries <= 9; tries += 1) {
        await vi.advanceTimersByTimeAsync(10_000);
        await until(() => asked === tries);
        await settle();
      }
      expect(Date.now() - START).toBeGreaterThanOrEqual(120_000);
      expect(await drawn()).toBeUndefined();
      expect(methods()).toEqual([]);
    },
  );

  it("is over within two minutes of the last token when the frame is gone, in the browser and on the server", async () => {
    await open();
    const stolen = inJar()?.value ?? "";
    for (const port of ports) port.close();
    vi.clearAllTimers();
    // A server whose clock is 30 seconds behind sees the same token as made later.
    const behind = signed({ iat: now() + 30, exp: now() + 90 });
    vi.setSystemTime(START + 89_000);
    expect(await drawn()).toMatchObject({ id: "person-1" });
    vi.setSystemTime(START + 90_000);
    expect(inJar()).toBeUndefined();
    // Not only because a browser keeps to Max-Age.
    expect(
      await refusal(app.person(request({ cookie: stolen }))),
    ).toMatchObject({
      status: 401,
    });
    vi.setSystemTime(START + 119_000);
    await expect(
      app.person(request({ cookie: behind })),
    ).resolves.toMatchObject({ id: "person-1" });
    vi.setSystemTime(START + 120_000);
    expect(
      await refusal(app.person(request({ cookie: behind }))),
    ).toMatchObject({ status: 401 });
  });

  it("counts the 45 seconds from when it asked for the token, however slow the trade is", async () => {
    await open();
    answering = async (asking) => {
      if (asking.method === "POST")
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      return app.session(asking);
    };
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => posts() === 1);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await vi.advanceTimersByTimeAsync(39_999);
    await settle();
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => asked === 2);
  });

  it("gives up a trade that hangs after 10 seconds, whoever does not answer, and tries again", async () => {
    await open();
    shell.silent = true;
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => asked === 1);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    delete shell.silent;
    answering = () => new Promise(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    await until(() => posts() === 1);
    expect(asked).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    answering = (asking) => app.session(asking);
    await vi.advanceTimersByTimeAsync(10_000);
    await until(() => posts() === 2);
    await settle();
    expect(await drawn()).toMatchObject({ id: "person-1" });
    // A drop that hangs holds up nothing either.
    shell.refuses = "unauthorized";
    answering = () => new Promise(() => undefined);
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => methods().includes("DELETE"));
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    delete shell.refuses;
    answering = (asking) => app.session(asking);
    screen.dispatchEvent(new Event("visibilitychange"));
    await until(() => posts() === 3);
    // Its answer would set the cookie of the test after this one.
    await settle();
  });

  it.each([
    [502, { error: "bad_gateway" }],
    [429, { error: "too_many_requests" }],
    [503, { error: "invalid_token" }],
    [404, "<html>"],
    [200, "<html>"],
  ])(
    "goes on after the app's own server answered %i with %j",
    async (status, body) => {
      await open();
      const answer = JSON.stringify(body);
      answering = () => Promise.resolve(new Response(answer, { status }));
      await vi.advanceTimersByTimeAsync(45_000);
      await until(() => posts() === 1);
      await settle();
      expect(methods()).toEqual(["POST"]);
      answering = (asking) => app.session(asking);
      await vi.advanceTimersByTimeAsync(10_000);
      await until(() => posts() === 2);
      await settle();
      vi.setSystemTime(Date.now() + 60_000);
      expect(await drawn()).toMatchObject({ id: "person-1" });
    },
  );

  it.each([401, 403])(
    "ends when the app's own server refuses the person with %i, whatever it calls that",
    async (status) => {
      await open();
      answering = (asking) =>
        asking.method === "POST"
          ? Promise.resolve(Response.json({ error: "unavailable" }, { status }))
          : app.session(asking);
      await vi.advanceTimersByTimeAsync(45_000);
      await until(() => methods().includes("DELETE"));
      await until(() => inJar() === undefined);
      expect(await drawn()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(600_000);
      await settle();
      expect(asked).toBe(1);
    },
  );

  it("lets the cookie of a page nobody looks at run out, and renews it as they come back", async () => {
    await open();
    screen.visibilityState = "hidden";
    await vi.advanceTimersByTimeAsync(120_000);
    await settle();
    expect(asked).toBe(0);
    expect(await drawn()).toBeUndefined();
    screen.visibilityState = "visible";
    screen.dispatchEvent(new Event("visibilitychange"));
    await until(() => methods().includes("POST"));
    await settle();
    expect(await drawn()).toMatchObject({ id: "person-1" });
    // Back within the time, there is nothing to renew.
    screen.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(asked).toBe(1);
    // In use is enough.
    screen.visibilityState = "hidden";
    screen.focused = true;
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => asked === 2);
  });

  it("drops the cookie at once when Metrics Book says that the person signs out, and stops the trade under way", async () => {
    const { mb, tell } = await open();
    const heard = vi.fn();
    mb.on("ended", heard);
    // The server is slow with the trade, and Metrics Book speaks before it answers.
    const slow = Promise.withResolvers<undefined>();
    answering = async (asking) => {
      if (asking.method === "POST") await slow.promise;
      return app.session(asking);
    };
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => methods().includes("POST"));
    tell("ended");
    await until(() => methods().includes("DELETE"));
    slow.resolve(undefined);
    await until(() => inJar() === undefined && heard.mock.calls.length > 0);
    expect(heard).toHaveBeenCalledWith(true);
    expect(await drawn()).toBeUndefined();
    // It goes also when the page does at that moment.
    expect(sent.at(-1)).toEqual({
      method: "DELETE",
      keepalive: true,
      known: "person-1",
    });
    // Their session lives a moment longer: nothing asks in that moment.
    screen.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(asked).toBe(1);
    shell.refuses = "unauthorized";
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => asked === 2);
    await until(() => inJar() === undefined);
    expect(await drawn()).toBeUndefined();
  });

  it("finds out by asking that the browser keeps no cookie, and goes on without", async () => {
    keeps = false;
    const { mb, start } = await load();
    await expect(start()).resolves.toEqual({ held: false });
    expect(methods()).toEqual(["POST", "GET", "DELETE"]);
    expect(reloads).toBe(0);
    asked = 0;
    await vi.advanceTimersByTimeAsync(600_000);
    await settle();
    expect(asked).toBe(0);
    answering = async (asking) => Response.json(await app.person(asking));
    expect(await (await mb.fetch("/api/orders")).json()).toMatchObject({
      id: "person-1",
    });
    expect(asked).toBe(1);
  });

  it("loads a page drawn for the last person again, once, before anything is shown to the next", async () => {
    await open();
    reloads = 0;
    // The frame died untold, and someone else signs in while its cookie lives.
    shell.person = "person-2";
    const shown = vi.fn();
    void (await load()).start().then(shown, shown);
    await until(() => reloads === 1);
    await settle();
    expect(shown).not.toHaveBeenCalled();
    // The page that comes is drawn with the new person's cookie.
    expect(await drawn()).toMatchObject({ id: "person-2" });
    await expect((await load()).start()).resolves.toEqual({ held: true });
    expect(reloads).toBe(1);
  });

  it("asks whom each tab was drawn for, and not whose the cookie has become since", async () => {
    await open();
    reloads = 0;
    shell.person = "person-2";
    // Both are drawn while the last person's cookie lives.
    const [one, other] = [await load(), await load()];
    void one.start();
    await until(() => reloads === 1);
    // The storage is each tab's own.
    stored.clear();
    expect(await drawn()).toMatchObject({ id: "person-2" });
    const shown = vi.fn();
    void other.start().then(shown, shown);
    await until(() => reloads === 2);
    await settle();
    expect(shown).not.toHaveBeenCalled();
  });

  it("loads both of two tabs again that were drawn before there was a cookie", async () => {
    const [one, other] = [await load(), await load()];
    void one.start();
    await until(() => reloads === 1);
    stored.clear();
    const shown = vi.fn();
    void other.start().then(shown, shown);
    await until(() => reloads === 2);
    await settle();
    expect(shown).not.toHaveBeenCalled();
    await expect((await load()).start()).resolves.toEqual({ held: true });
  });

  it("shows a page drawn for the person before its trade is answered, and asks nothing else", async () => {
    await open();
    answering = () => new Promise(() => undefined);
    await expect((await load()).start()).resolves.toEqual({ held: true });
    await until(() => posts() === 1);
    await settle();
    expect(methods()).toEqual(["POST"]);
    expect(asked).toBe(1);
  });

  it("tries to start again for about 20 seconds while something does not answer, and then says so", async () => {
    keysDown = true;
    void (await load()).start();
    await until(() => posts() === 1);
    await settle();
    keysDown = false;
    app = metricsBook({ stack: STACK, origin: APP });
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => reloads === 1);

    const { start } = await load();
    await until(() => inJar() !== undefined);
    sent = [];
    shell.refuses = "rate_limited";
    const starting = start();
    const failed = refusal(starting);
    asked = 0;
    for (const [tries, wait] of [1_000, 2_000, 4_000, 8_000].entries()) {
      await until(() => asked === tries + 1);
      await settle();
      await vi.advanceTimersByTimeAsync(wait);
    }
    expect(await failed).toMatchObject({ code: "rate_limited" });
    expect(asked).toBe(5);
    // It says nothing of the person, so what they hold stays.
    expect(sent).toEqual([]);
    delete shell.refuses;

    // Of a page drawn for nobody, whose server is gone by now: said in words.
    const late = await load("");
    answering = () => Promise.reject(new TypeError("Failed to fetch"));
    const gone = refusal(late.start());
    for (const wait of [1_000, 2_000, 4_000, 8_000]) {
      await settle();
      await vi.advanceTimersByTimeAsync(wait);
    }
    expect(await gone).toMatchObject({
      code: "unreachable",
      message: "This app's server could not be reached. Try again.",
    });
    answering = (asking) => app.session(asking);
    await expect(start()).resolves.toEqual({ held: true });
  });

  it("shows nothing, and does not go round, where loading again does not help", async () => {
    // A server that draws for the last person whatever it is sent.
    void (await load("person-2")).start();
    await until(() => reloads === 1);
    expect(await refusal((await load("person-2")).start())).toMatchObject({
      code: "other_person",
    });
    expect(reloads).toBe(1);
    expect(await drawn()).toBeUndefined();
    // Or that writes nobody's id into its pages.
    void (await load("")).start();
    await until(() => reloads === 2);
    const nobody = await refusal((await load("")).start());
    expect(nobody).toMatchObject({ code: "other_person" });
    expect(nobody.message).toContain("write the person's id");
    expect(reloads).toBe(2);
  });

  it("leaves the next person's cookie when a tab of the last one is refused", async () => {
    const { tell } = await open();
    if (jar === undefined) throw new Error("no cookie");
    jar = { ...jar, value: signed({ sub: "person-2" }) };
    shell.refuses = "app_changed";
    await vi.advanceTimersByTimeAsync(45_000);
    await until(() => methods().includes("DELETE"));
    await settle();
    expect(await drawn()).toMatchObject({ id: "person-2" });
    tell("ended");
    await until(() => methods().length === 2);
    await settle();
    expect(await drawn()).toMatchObject({ id: "person-2" });
  });

  it.each([undefined, "forbidden", "app_part_not_found"])(
    "starts in no view, sends nothing there and leaves the app's cookie (its token: %s)",
    async (refuses) => {
      await open();
      shell.view = true;
      if (refuses !== undefined) shell.refuses = refuses;
      const { mb } = await load();
      expect(
        await refusal(mb.session(PATH, { drawnFor: undefined })),
      ).toMatchObject({ code: "not_available" });
      await settle();
      expect(sent).toEqual([]);
      expect(asked).toBe(0);
      expect(await drawn()).toMatchObject({ id: "person-1" });
    },
  );

  it("starts at no other address, and can be asked again, with one listener left", async () => {
    const { mb, start, tell } = await load();
    for (let turn = 0; turn < 3; turn += 1) {
      shell.refuses = "app_not_found";
      expect(await refusal(start())).toMatchObject({ code: "app_not_found" });
    }
    await settle();
    sent = [];
    tell("ended");
    await until(() => methods().includes("DELETE"));
    await settle();
    expect(methods()).toEqual(["DELETE"]);
    delete shell.refuses;
    expect(
      await refusal(mb.session(`${SIBLING}${PATH}`, { drawnFor: undefined })),
    ).toMatchObject({ code: "other_origin" });
    answering = () => Promise.resolve(new Response("", { status: 404 }));
    const unmounted = refusal(start());
    for (const wait of [1_000, 2_000, 4_000, 8_000]) {
      await settle();
      await vi.advanceTimersByTimeAsync(wait);
    }
    expect((await unmounted).message).toContain(`${PATH} answered 404`);
    answering = (asking) => app.session(asking);
    // Two calls are one session.
    const first = start();
    expect(start()).toBe(first);
    await until(() => reloads === 1);
  });
});
