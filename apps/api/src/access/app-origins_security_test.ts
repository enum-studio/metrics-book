import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { deployedApps } from "./app-origins.js";
import type { AppDeclaration } from "./declared-apps.js";
import type { ProjectApp } from "./page-catalog.js";

// Where a person's token is sent and what their page may frame: the start is
// refused on any origin mb check would refuse, and on the api's own host.
const app = (name: string, origin = `https://${name}.example.com`) =>
  ({
    name,
    label: name,
    owner: "supply@example.com",
    contract: "trial-1",
    origin,
    permissions: { see: { label: "See", roles: ["viewer"] } },
    screens: { home: { label: "Home", path: "/", permission: "see" } },
  }) satisfies ProjectApp;

const PUBLIC = new URL("https://metrics.example.com");
const LOCAL = new URL("http://localhost:3000");
const apps = [app("purchasing"), app("payroll")];
const deployed = (
  value: string,
  { base = PUBLIC, declared = apps, frontends = [] as AppDeclaration[] } = {},
) => deployedApps(declared, value, base, frontends).map(({ origin }) => origin);

// The feeds job sends an app's credential to the origin its own Python finds
// (apps/cli/tests/project/deployed_origins_security_test.py): one list for both.
type Case = {
  name: string;
  apps: Record<string, string>;
  value: string;
  public_base_url: string;
  frontends: Omit<AppDeclaration, "scopes">[];
} & ({ origins: Record<string, string> } | { refused: string });
const shared = JSON.parse(
  readFileSync(
    new URL(
      "../../../../stack/tests/fixtures/app_origins.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Case[];

it.each(shared)("finds the origins the feeds job finds: $name", (each) => {
  const find = () =>
    Object.fromEntries(
      deployedApps(
        Object.entries(each.apps).map(([name, origin]) => app(name, origin)),
        each.value,
        new URL(each.public_base_url),
        each.frontends.map((frontend) => ({ scopes: [], ...frontend })),
      ).map(({ name, origin }) => [name, origin]),
    );
  if ("origins" in each) expect(find()).toEqual(each.origins);
  else expect(find).toThrow(each.refused);
});

it("keeps each file's origin, and takes a deployment's own where it names one", () => {
  expect(deployed("")).toEqual([
    "https://purchasing.example.com",
    "https://payroll.example.com",
  ]);
  expect(
    deployed(
      "purchasing=https://purchasing.staging.example.com, payroll=https://payroll.staging.example.com",
    ),
  ).toEqual([
    "https://purchasing.staging.example.com",
    "https://payroll.staging.example.com",
  ]);
  expect(deployedApps([], "", PUBLIC, [])).toEqual([]);
});

it.each([
  "purchasing",
  "purchasing=",
  "=https://a.example.com",
  "purchasing=https://a.example.com,",
  "purchasing=https://a.example.com;payroll=https://b.example.com",
  "purchasing=http://purchasing.staging.example.com",
  "purchasing=https://purchasing.staging.example.com/",
  "purchasing=https://purchasing.staging.example.com/orders",
  "purchasing=https://purchasing.staging.example.com:443",
  "purchasing=https://purchasing.staging.example.com:8443",
  "purchasing=https://Purchasing.example.com",
  "purchasing=https://user:pass@purchasing.example.com",
  "purchasing=https://*.example.com",
  "purchasing=https://192.0.2.10",
  "purchasing=https://[2001:db8::1]",
  "purchasing=https://purchasing",
  "purchasing=https://purchasing.internal",
  "purchasing=https://purchasing.localhost",
  "purchasing=https://xn--purchasing-9za.example.com",
  "purchasing=https://a.example.com'",
  "purchasing=javascript:alert(1)",
  "purchasing=http://purchasing.localhost:5174",
])("refuses to start on %s", (value) => {
  expect(() => deployed(value)).toThrow(/^APP_ORIGINS: /u);
});

it("prints no part of an address it refuses, which can hold a password", () => {
  for (const value of [
    "purchasing=https://user:synthetic-pass@purchasing.example.com",
    "synthetic-pass",
  ])
    expect(() => deployed(value)).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("synthetic-pass") as string,
      }) as Error,
    );
});

it("refuses an app the project does not declare, and one named twice", () => {
  expect(() => deployed("receiving=https://a.example.com")).toThrow(
    "names an app that apps/ does not declare",
  );
  expect(() =>
    deployed(
      "purchasing=https://a.example.com,purchasing=https://b.example.com",
    ),
  ).toThrow("a second time");
});

it("refuses two apps on one origin, from the files, the deployment or one of each", () => {
  const shared = "is also the origin of the app purchasing";
  expect(() =>
    deployed("", {
      declared: [app("purchasing"), app("payroll", apps[0]?.origin)],
    }),
  ).toThrow(shared);
  expect(() => deployed("payroll=https://purchasing.example.com")).toThrow(
    shared,
  );
  expect(() =>
    deployed(
      "purchasing=https://one.example.com,payroll=https://one.example.com",
    ),
  ).toThrow(shared);
});

it("refuses an app on the api's own host, on any port", () => {
  const own = "on this stack's own host";
  for (const value of [
    "purchasing=https://metrics.example.com",
    "purchasing=https://metrics.example.com:8443",
  ])
    expect(() => deployed(value)).toThrow(own);
  expect(() =>
    deployed("", {
      declared: [app("purchasing", "https://metrics.example.com")],
    }),
  ).toThrow(own);
  // The api on another port than the app's.
  expect(() =>
    deployed("purchasing=https://metrics.example.com", {
      base: new URL("https://metrics.example.com:8443"),
    }),
  ).toThrow(own);
  expect(() =>
    deployed("purchasing=http://localhost:5174", { base: LOCAL }),
  ).toThrow(own);
});

it("refuses an app on a declared frontend's origin, by its origins or where it signs in", () => {
  const frontend = (over: Partial<AppDeclaration>): AppDeclaration => ({
    name: "shop",
    redirect_uris: ["https://other.example.com/callback"],
    scopes: [],
    ...over,
  });
  for (const over of [
    { origins: ["https://purchasing.example.com"] },
    { redirect_uris: ["https://purchasing.example.com/callback"] },
  ])
    expect(() => deployed("", { frontends: [frontend(over)] })).toThrow(
      "is also the origin of the frontend shop in access/apps.yml",
    );
});

it("takes a localhost name over http only beside a stack on loopback", () => {
  const value = "purchasing=http://purchasing.localhost:5174";
  expect(deployed(value, { base: LOCAL })[0]).toBe(
    "http://purchasing.localhost:5174",
  );
  expect(() => deployed(value)).toThrow(/^APP_ORIGINS: purchasing /u);
  for (const refused of [
    "http://purchasing.example.com:5174",
    "http://127.0.0.1:5174",
    "http://purchasing.localhost:5174/orders",
    "http://a.b.localhost.example.com:5174",
  ])
    expect(() => deployed(`purchasing=${refused}`, { base: LOCAL })).toThrow(
      /^APP_ORIGINS: purchasing /u,
    );
});
