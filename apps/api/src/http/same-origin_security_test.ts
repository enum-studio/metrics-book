import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { cookieCrossSiteRefusal, crossSiteRefusal } from "../app.js";
import { isCrossSite, sameOrigin } from "./same-origin.js";

const BASE = "https://metrics.example.com";
const REFUSAL = { error: "Values can only be read from this site's own page." };

type Env = { Variables: { principal: { kind: string } } };

/**
 * A route as the API mounts one: the credential first, then the cross-site
 * refusal, then the handler. "Bearer person" and a cookie are a person,
 * "Bearer service" a service account, nothing at all a 401.
 */
function route(navigation: boolean, applies?: (kind: string) => boolean) {
  const app = new Hono<Env>();
  app.onError((error, c) =>
    error instanceof HTTPException
      ? c.json({ error: "unauthorized" }, error.status)
      : c.json({ error: "unexpected" }, 500),
  );
  app.on(
    ["GET", "HEAD", "POST", "PUT", "DELETE"],
    "/read",
    async (c, next) => {
      const authorization = c.req.header("authorization");
      const kind =
        authorization === "Bearer service"
          ? "service_account"
          : authorization === "Bearer person" ||
              c.req.header("cookie") !== undefined
            ? "person"
            : undefined;
      if (kind === undefined) throw new HTTPException(401);
      c.set("principal", { kind });
      await next();
    },
    sameOrigin<Env>({
      origin: BASE,
      navigation,
      ...(applies && {
        applies: (c) => applies(c.get("principal").kind),
      }),
      refuse: (c) => c.json(REFUSAL, 403),
    }),
    (c) => c.json({ ok: true }),
  );
  return app;
}

const send = (
  app: Hono<Env>,
  headers: Record<string, string>,
  method = "GET",
) =>
  app.request("/read", {
    method,
    headers: { cookie: "session=s", ...headers },
  });

const REFUSED_SITES = ["cross-site", "same-site", "CROSS-SITE", "", "bogus"];
const FOREIGN_ORIGINS = [
  "https://attacker.invalid",
  "null",
  `${BASE}/`,
  "https://METRICS.example.com",
  "http://metrics.example.com",
  "https://evil.metrics.example.com",
];

describe("sameOrigin", () => {
  it("passes a same-origin page and a client that sends neither header", async () => {
    for (const method of ["GET", "POST", "PUT", "DELETE"])
      for (const headers of [
        {},
        { "sec-fetch-site": "same-origin" },
        { "sec-fetch-site": "Same-Origin" },
        { "sec-fetch-site": "same-origin", origin: BASE },
        { origin: BASE },
      ] as Record<string, string>[]) {
        const response = await send(route(false), headers, method);
        expect(response.status, `${method} ${JSON.stringify(headers)}`).toBe(
          200,
        );
      }
  });

  it("refuses every other sent fetch site with the route's own refusal", async () => {
    for (const navigation of [false, true])
      for (const method of ["GET", "POST", "PUT", "DELETE"])
        for (const site of REFUSED_SITES) {
          const response = await send(
            route(navigation),
            { "sec-fetch-site": site, origin: BASE },
            method,
          );
          expect(response.status, `${method} ${site}`).toBe(403);
          expect(await response.json()).toEqual(REFUSAL);
        }
  });

  it("refuses a sent Origin that is not exactly the api's, whatever the fetch site", async () => {
    for (const method of ["GET", "POST"])
      for (const origin of FOREIGN_ORIGINS)
        for (const site of [undefined, "same-origin", "none"]) {
          const response = await send(
            route(true),
            { origin, ...(site !== undefined && { "sec-fetch-site": site }) },
            method,
          );
          expect(response.status, `${method} ${origin} ${String(site)}`).toBe(
            403,
          );
          expect(await response.json()).toEqual(REFUSAL);
        }
  });

  it("passes a person's own navigation only on a read that allows it", async () => {
    const none = { "sec-fetch-site": "none" };
    expect((await send(route(true), none, "GET")).status).toBe(200);
    expect((await send(route(true), none, "HEAD")).status).toBe(200);
    expect((await send(route(false), none, "GET")).status).toBe(403);
    for (const method of ["POST", "PUT", "DELETE"])
      expect((await send(route(true), none, method)).status, method).toBe(403);
  });

  it("passes a bearer token from any site and origin: the rule guards the cookie, which a bearer request never uses", async () => {
    // A declared app's page on its own origin sends these with every fetch,
    // beside its own token (docs/decisions/auth.md, declared apps).
    for (const authorization of ["Bearer person", "Bearer service"])
      for (const navigation of [false, true])
        for (const method of ["GET", "POST", "PUT", "DELETE"])
          for (const headers of [
            {},
            { "sec-fetch-site": "cross-site" },
            { "sec-fetch-site": "same-site" },
            {
              "sec-fetch-site": "cross-site",
              origin: "https://app.example.com",
            },
            { "sec-fetch-site": "same-site", origin: "http://localhost:5173" },
          ] as Record<string, string>[]) {
            const response = await route(navigation).request("/read", {
              method,
              // The cookie beside it changes nothing: authenticate reads the
              // bearer alone.
              headers: { authorization, cookie: "session=s", ...headers },
            });
            expect(
              response.status,
              `${authorization} ${method} ${JSON.stringify(headers)}`,
            ).toBe(200);
          }
  });

  it("still refuses the cookie from another site beside an empty Authorization header", async () => {
    // An empty header is no bearer: a closed instance reads the cookie then.
    for (const site of ["cross-site", "same-site"]) {
      const response = await send(route(false), {
        authorization: "",
        "sec-fetch-site": site,
      });
      expect(response.status, site).toBe(403);
      expect(await response.json()).toEqual(REFUSAL);
    }
  });

  it("authenticates before it refuses, so a stranger gets 401", async () => {
    const response = await route(false).request("/read", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(response.status).toBe(401);
  });

  it("checks only the principals a route names, and every cookie request by default", async () => {
    const crossSite = { "sec-fetch-site": "cross-site" };
    expect((await send(route(true), crossSite)).status).toBe(403);
    expect(
      (
        await send(
          route(true, (kind) => kind === "person"),
          crossSite,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await send(
          route(true, (kind) => kind === "service_account"),
          crossSite,
        )
      ).status,
    ).toBe(200);
  });
});

describe("isCrossSite without an origin, as crossSiteRefusal uses it", () => {
  const app = new Hono();
  app.all("/write", (c) => {
    const refusal = crossSiteRefusal(c, "An admin request can only be made");
    return refusal ?? c.json({ ok: true, cross: isCrossSite(c) });
  });
  const write = (headers: Record<string, string>) =>
    app.request("/write", { method: "POST", headers });

  it("passes same-origin and no header, and leaves Origin to the global guard", async () => {
    for (const headers of [
      {},
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "same-origin", origin: "https://attacker.invalid" },
    ] as Record<string, string>[])
      expect((await write(headers)).status, JSON.stringify(headers)).toBe(200);
  });

  it("refuses navigation and every other sent fetch site with its refusal", async () => {
    for (const site of [...REFUSED_SITES, "none"]) {
      const response = await write({ "sec-fetch-site": site });
      expect(response.status, site).toBe(403);
      expect(await response.json()).toEqual({
        error: "An admin request can only be made from this site's own page.",
      });
    }
  });

  it("refuses a bearer token from another site too: a form route never reads one", async () => {
    const response = await write({
      authorization: "Bearer person",
      "sec-fetch-site": "cross-site",
    });
    expect(response.status).toBe(403);
  });
});

describe("cookieCrossSiteRefusal, as the data routes use it", () => {
  const app = new Hono();
  app.all("/data", (c) => {
    const refusal = cookieCrossSiteRefusal(
      c,
      "An admin request can only be made",
    );
    return refusal ?? c.json({ ok: true });
  });
  const data = (headers: Record<string, string>, method = "GET") =>
    app.request("/data", { method, headers });

  it("passes a bearer token from another site, so a declared app's page reads with its own token", async () => {
    for (const method of ["GET", "POST"])
      for (const site of ["cross-site", "same-site", "none"])
        expect(
          (
            await data(
              {
                authorization: "Bearer token",
                cookie: "session=s",
                "sec-fetch-site": site,
                origin: "https://app.example.com",
              },
              method,
            )
          ).status,
          `${method} ${site}`,
        ).toBe(200);
  });

  it("refuses the cookie from another site, an empty Authorization header beside it included", async () => {
    for (const headers of [
      { cookie: "session=s", "sec-fetch-site": "cross-site" },
      { cookie: "session=s", "sec-fetch-site": "same-site" },
      { cookie: "session=s", authorization: "", "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" },
    ] as Record<string, string>[]) {
      const response = await data(headers);
      expect(response.status, JSON.stringify(headers)).toBe(403);
    }
  });
});
