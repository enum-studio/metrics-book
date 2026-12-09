import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type AppDeclaration, checkApps } from "./declared-apps.js";

// The api refuses at start what mb check refuses
// (apps/cli/tests/checks/test_declared_apps.py), and what only the deployment
// knows: an app on the stack's own public origin.

const SAFE: AppDeclaration = {
  name: "portal",
  redirect_uris: [
    "https://portal.example.com/auth/callback",
    "http://localhost:5173/auth/callback",
    "http://127.0.0.1:8080/callback",
  ],
  origins: ["https://portal.example.com", "http://localhost:5173"],
  scopes: ["metrics:read", "offline_access", "profile"],
};
const OWN = "https://metrics.example.com";

const refusal = (app: Partial<AppDeclaration>, own?: string) => {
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
    expect(refusal({ origins: [OWN] }, OWN)).toContain("(apps.own_origin)");
    expect(refusal({ redirect_uris: [`${OWN}/callback`] }, OWN)).toContain(
      "(apps.own_origin)",
    );
    expect(refusal({ origins: [OWN] })).toBeNull();
  });

  it("holds the same schema as mb check", () => {
    const read = (path: string) =>
      readFileSync(new URL(path, import.meta.url), "utf8");
    expect(read("./schemas/apps.schema.json")).toBe(
      read("../../../cli/src/metrics_book/schemas/apps.schema.json"),
    );
  });
});
