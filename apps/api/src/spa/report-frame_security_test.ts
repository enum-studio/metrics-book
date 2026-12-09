import { DEFAULT_UI } from "../services/ui.js";
import { grantAccess } from "../../test/database-grants.js";
import { expect, it } from "vitest";
import { app, assignments, signIn } from "../../test/mcp-harness.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { isScreenPath } from "./spa.js";
import { cookiePrefixFor } from "../auth/auth.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

it("serves only a constant authenticated frame document under its own policy", async () => {
  const { cookie, rule } = await signIn();
  expect(isScreenPath("/report-frame", DEFAULT_UI)).toBe(false);
  for (const path of [
    "/report-frame",
    "/report%2Dframe",
    "/report-frame?html=%3Cscript%3Ebad%3C/script%3E",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await app.request(path, { method, headers: { cookie } });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(
        method === "HEAD" ? "" : "<!doctype html><title>Report</title>",
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("content-security-policy")).toBe(
        "default-src 'none'; script-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net 'unsafe-inline' 'unsafe-eval'; style-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.googleapis.com 'unsafe-inline'; font-src http://localhost:3000/brand/fonts/ https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.gstatic.com data:; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; img-src data: blob:; connect-src data: blob:; frame-src 'none'",
      );
    }
  }
  assignments.splice(assignments.indexOf(rule), 1);
  await grantAccess(assignments);
  for (const [headers, status] of [
    [{}, 401],
    [{ cookie: `${SESSION_COOKIE}=junk` }, 401],
    [{ cookie }, 403],
  ] as const) {
    const response = await app.request("/report-frame", { headers });
    expect(response.status).toBe(status);
    expect(response.headers.get("content-security-policy")).toBe(
      CONTENT_SECURITY_POLICY,
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  }
  expect(
    (await app.request("/report-frame/", { headers: { cookie } })).status,
  ).not.toBe(200);
});
