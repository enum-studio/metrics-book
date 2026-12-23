import { expect, it } from "vitest";
import { grantAccess } from "../../test/database-grants.js";
import { app, assignments, signIn } from "../../test/mcp-harness.js";
import { DEFAULT_BRAND } from "../brand/load.js";
import { cookiePrefixFor } from "../auth/auth.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { DEFAULT_UI } from "../services/ui.js";
import { navFramePolicy } from "./nav-frame.js";
import { isScreenPath } from "./spa.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

/** The whole policy: the drawing gets no call, no eval and no script from anywhere. */
const POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src http://localhost:3000/brand/fonts/ data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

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

const PINNED = "https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5.1.0/";
const branded = (...hrefs: string[]) => ({
  ...DEFAULT_BRAND,
  files: new Map([
    [
      "brand.json",
      {
        body: new TextEncoder().encode(
          JSON.stringify({ kit: { fonts: hrefs.map((href) => ({ href })) } }),
        ),
        type: "application/json",
      },
    ],
  ]),
});
const sources = (policy: string, directive: string) =>
  (
    policy.split("; ").find((each) => each.startsWith(`${directive} `)) ?? ""
  ).split(" ");

/** How a browser matches an address against a source that ends in a slash. */
const allows = (policy: string, directive: string, address: string) => {
  const { href } = new URL(address);
  return sources(policy, directive).some(
    (source) => source.endsWith("/") && href.startsWith(source),
  );
};

it("names a brand's pinned font by its own package and version, and no host", () => {
  const policy = navFramePolicy(
    new URL("http://localhost:3000"),
    branded(`${PINNED}index.css`),
  );

  for (const directive of ["style-src", "font-src"]) {
    expect(sources(policy, directive)).toContain(PINNED);
    expect(allows(policy, directive, `${PINNED}files/inter.woff2`)).toBe(true);
    for (const refused of [
      "https://cdn.jsdelivr.net/npm/someone-elses@1.0.0/index.css",
      "https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5.1.1/index.css",
      `${PINNED}../../someone-elses@1.0.0/index.css`,
      `${PINNED}%2e%2e/index.css`,
    ])
      expect(allows(policy, directive, refused)).toBe(false);
  }
  expect(policy).not.toContain("https://cdn.jsdelivr.net ");
});

it.each([
  "https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@latest/index.css",
  "https://cdn.jsdelivr.net/npm/someone-elses@1.0.0/index.css",
  "https://cdn.jsdelivr.net/npm/@fontsource/inter@5.1.0/../x@1.0.0/index.css",
  "https://example.com/npm/@fontsource/inter@5.1.0/index.css",
])("names nothing outside for %s", (href) => {
  const policy = navFramePolicy(
    new URL("http://localhost:3000"),
    branded(href),
  );

  expect(policy).not.toMatch(/jsdelivr|example\.com/u);
});
