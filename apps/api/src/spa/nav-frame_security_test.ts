import { expect, it } from "vitest";
import { grantAccess } from "../../test/database-grants.js";
import { app, assignments, signIn } from "../../test/mcp-harness.js";
import { cookiePrefixFor } from "../auth/auth.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { DEFAULT_UI } from "../services/ui.js";
import { isScreenPath } from "./spa.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

/** The whole policy: the drawing gets no call, no eval and no script from anywhere. */
const POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src https://cdn.jsdelivr.net 'unsafe-inline'; font-src http://localhost:3000/brand/fonts/ https://cdn.jsdelivr.net data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

it("serves only a constant authenticated frame document under its own policy alone", async () => {
  const { cookie, rule } = await signIn();
  expect(isScreenPath("/nav-frame", DEFAULT_UI)).toBe(false);
  for (const path of [
    "/nav-frame",
    "/nav%2Dframe",
    "/nav-frame?script=%3Cscript%3Ebad%3C/script%3E",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await app.request(path, { method, headers: { cookie } });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(
        method === "HEAD" ? "" : "<!doctype html><title>Navigation</title>",
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      // One policy, so the app's own is not also sent.
      expect(response.headers.get("content-security-policy")).toBe(POLICY);
    }
  }
  assignments.splice(assignments.indexOf(rule), 1);
  await grantAccess(assignments);
  for (const [headers, status] of [
    [{}, 401],
    [{ cookie: `${SESSION_COOKIE}=junk` }, 401],
    [{ authorization: "Bearer junk" }, 401],
    [{ cookie }, 403],
  ] as const) {
    const response = await app.request("/nav-frame", { headers });
    expect(response.status).toBe(status);
    expect(response.headers.get("content-security-policy")).toBe(
      CONTENT_SECURITY_POLICY,
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  }
  expect(
    (await app.request("/nav-frame/", { headers: { cookie } })).status,
  ).not.toBe(200);
});
