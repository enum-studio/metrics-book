import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type AppDeclaration,
  checkApps,
  LOCAL_HOSTS,
} from "./declared-apps.js";

// The api refuses at start what mb check refuses
// (apps/cli/tests/checks/test_declared_apps.py), and what only the deployment
// knows: an app on the stack's own public origin, and plain http on loopback
// while the stack is served over https.

const SAFE: AppDeclaration = {
  name: "portal",
  redirect_uris: [
    "https://portal.example.com/auth/callback",
    "https://xn--bcher-kva.example/cb",
    "https://portal.example.com:8443/cb?next=1",
  ],
  origins: ["https://portal.example.com", "https://xn--bcher-kva.example"],
  scopes: ["metrics:read", "offline_access", "profile"],
};
const LOCAL: AppDeclaration = {
  name: "local",
  redirect_uris: [
    "http://localhost:5173/auth/callback",
    "http://127.0.0.1:8080/callback",
    "http://[::1]:5173/callback",
  ],
  origins: ["http://localhost:5173", "http://[::1]:5173"],
  scopes: ["metrics:read"],
};
const OWN = new URL("https://metrics.example.com");
const OWN_LOCAL = new URL("http://localhost:3000");

const refusal = (app: Partial<AppDeclaration>, own?: URL) => {
  try {
    checkApps([{ ...SAFE, ...app }], own);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return null;
};

describe("checkApps", () => {
  it("passes a safe declaration, and no declaration", () => {
    expect(() => {
      checkApps([SAFE, { ...SAFE, name: "server_side", origins: [] }], OWN);
    }).not.toThrow();
    expect(() => {
      checkApps([], OWN);
    }).not.toThrow();
  });

  it("passes plain http on loopback while the stack itself is served over http", () => {
    expect(() => {
      checkApps([SAFE, LOCAL], OWN_LOCAL);
    }).not.toThrow();
    expect(() => {
      checkApps([LOCAL]);
    }).not.toThrow();
  });

  it.each<[Partial<AppDeclaration>]>([
    [{ redirect_uris: ["http://localhost:5173/auth/callback"] }],
    [{ redirect_uris: ["http://127.0.0.1:8080/callback"] }],
    [{ origins: ["http://localhost:5173"] }],
    [{ origins: ["http://127.0.0.1:8080"] }],
    [{ redirect_uris: ["http://[::1]:5173/callback"] }],
    [{ origins: ["http://[::1]:5173"] }],
  ])(
    "refuses plain http on loopback when PUBLIC_BASE_URL is https: %j",
    (app) => {
      expect(refusal(app, OWN)).toMatch(
        /PUBLIC_BASE_URL is https.*\(apps\.not_https\)/u,
      );
      expect(refusal(app, OWN_LOCAL)).toBeNull();
    },
  );

  it.each<[Partial<AppDeclaration>, string]>([
    [{ redirect_uris: ["http://portal.example.com/cb"] }, "apps.not_https"],
    [{ redirect_uris: ["portal://callback"] }, "apps.not_https"],
    [{ origins: ["http://portal.example.com"] }, "apps.not_https"],
    [{ redirect_uris: ["https://*.example.com/cb"] }, "apps.wildcard"],
    [{ origins: ["*"] }, "apps.wildcard"],
    [{ origins: ["https://portal.example.com/app"] }, "apps.origin_not_bare"],
    [{ origins: ["https://portal.example.com/"] }, "apps.origin_not_bare"],
    [{ origins: ["https://portal.example.com?a=1"] }, "apps.origin_not_bare"],
    [{ origins: ["https://portal.example.com#top"] }, "apps.origin_not_bare"],
    [{ origins: ["https://Portal.example.com:443"] }, "apps.origin_not_bare"],
    [
      { redirect_uris: ["https://portal.example.com/cb#done"] },
      "apps.redirect_invalid",
    ],
    [
      { redirect_uris: ["https://user:pw@portal.example.com/cb"] },
      "apps.redirect_invalid",
    ],
    // Taken exactly as written: a value a browser reads as another URL is
    // refused, as mb check refuses it.
    [
      { redirect_uris: ["https://evil.example\\@portal.example.com/cb"] },
      "apps.redirect_invalid",
    ],
    [
      { redirect_uris: ["https:portal.example.com/cb"] },
      "apps.redirect_invalid",
    ],
    [
      { redirect_uris: ["https://Portal.example.com:443/cb"] },
      "apps.redirect_invalid",
    ],
    [
      { redirect_uris: ["https://portal.example.com"] },
      "apps.redirect_invalid",
    ],
    [
      { redirect_uris: ["https://portal.example.com/a/../cb"] },
      "apps.redirect_invalid",
    ],
    [{ redirect_uris: ["https://bücher.example/cb"] }, "apps.redirect_invalid"],
    [
      { origins: ["https://evil.example\\@portal.example.com"] },
      "apps.origin_not_bare",
    ],
    [{ origins: ["https:portal.example.com"] }, "apps.origin_not_bare"],
    [{ origins: ["https://bücher.example"] }, "apps.origin_not_bare"],
    [{ scopes: ["metrics:read", "access:write"] }, "apps.scope_not_allowed"],
    [{ scopes: ["metrics:read", "ops:write"] }, "apps.scope_not_allowed"],
    [{ scopes: ["metrics:read", "alerts:write"] }, "apps.scope_not_allowed"],
  ])("refuses %j with %s", (app, code) => {
    expect(refusal(app)).toContain(`(${code})`);
  });

  it("refuses a repeated name", () => {
    expect(() => {
      checkApps([SAFE, SAFE]);
    }).toThrow(/apps\.name_repeated/u);
  });

  it("refuses an origin or redirect URI on the stack's own origin", () => {
    expect(refusal({ origins: [OWN.origin] }, OWN)).toContain(
      "(apps.own_origin)",
    );
    expect(
      refusal({ redirect_uris: [`${OWN.origin}/callback`] }, OWN),
    ).toContain("(apps.own_origin)");
    expect(refusal({ origins: [OWN.origin] })).toBeNull();
  });

  it("means by loopback what mb check and createApi mean: localhost, 127.0.0.1 and [::1]", () => {
    const read = (path: string) =>
      readFileSync(new URL(path, import.meta.url), "utf8");
    // The quoted hosts of each copy's one list, brackets dropped: Python's
    // urlsplit reads the host of http://[::1] as "::1", URL as "[::1]".
    const hosts = (source: string, list: RegExp) =>
      [...(list.exec(source)?.[1] ?? "").matchAll(/"([^"]+)"/gu)]
        .map((match) => (match[1] ?? "").replace(/^\[(.*)\]$/u, "$1"))
        .sort();
    const api = [...LOCAL_HOSTS]
      .map((host) => host.replace(/^\[(.*)\]$/u, "$1"))
      .sort();
    expect(api).toEqual(["127.0.0.1", "::1", "localhost"]);
    expect(
      hosts(
        read("../../../cli/src/metrics_book/project/apps.py"),
        /^LOCAL_HOSTS: Final = \(([^)]*)\)/mu,
      ),
    ).toEqual(api);
    expect(
      hosts(
        read("../../../../packages/client/src/index.ts"),
        /^const LOOPBACK = new Set\(\[(.*)\]\);$/mu,
      ),
    ).toEqual(api);
  });

  it("holds the same schema as mb check", () => {
    const read = (path: string) =>
      readFileSync(new URL(path, import.meta.url), "utf8");
    expect(read("./schemas/apps.schema.json")).toBe(
      read("../../../cli/src/metrics_book/schemas/apps.schema.json"),
    );
  });
});
