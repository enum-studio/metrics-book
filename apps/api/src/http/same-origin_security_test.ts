import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { crossSiteRefusal } from "../app.js";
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

  it("treats a bearer token as it always has: no browser header passes, a sent one is checked", async () => {
    for (const authorization of ["Bearer person", "Bearer service"]) {
      const bearer = (headers: Record<string, string>, method = "GET") =>
        route(false).request("/read", {
          method,
          headers: { authorization, ...headers },
        });
      expect((await bearer({})).status).toBe(200);
      expect((await bearer({}, "POST")).status).toBe(200);
      expect((await bearer({ "sec-fetch-site": "cross-site" })).status).toBe(
        403,
      );
      expect(
        (await bearer({ origin: "https://attacker.invalid" }, "POST")).status,
      ).toBe(403);
    }
  });

  it("authenticates before it refuses, so a stranger gets 401", async () => {
    const response = await route(false).request("/read", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(response.status).toBe(401);
  });

  it("checks only the principals a route names, and every one by default", async () => {
    const people = route(true, (kind) => kind === "person");
    const crossSite = { "sec-fetch-site": "cross-site" };
    expect((await send(people, crossSite)).status).toBe(403);
    expect(
      (
        await people.request("/read", {
          headers: { authorization: "Bearer service", ...crossSite },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await route(true).request("/read", {
          headers: { authorization: "Bearer service", ...crossSite },
        })
      ).status,
    ).toBe(403);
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
});
