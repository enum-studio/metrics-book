import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectWith } from "../../test/access.js";
import { loadConfig } from "../config.js";
import { signInOrderOf } from "./providers.js";
import { SIGN_IN_SCHEMA } from "./sign-in-declaration.js";
import { inOrder } from "./sign-in-page.js";

// stack.yml's sign_in decides which sign-in options exist. A client whose
// secrets happen to be present must not add a button nobody reviewed, and a
// reviewed option must not quietly vanish because its secret is missing.

const TENANT = "8a2b1c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CLIENTS = {
  google: { GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret" },
  microsoft: {
    MICROSOFT_CLIENT_ID: "m-id",
    MICROSOFT_CLIENT_SECRET: "m-secret",
    MICROSOFT_TENANT_ID: TENANT,
  },
  oidc: {
    OIDC_CLIENT_ID: "o-id",
    OIDC_CLIENT_SECRET: "o-secret",
    OIDC_PROVIDER_ID: "okta",
    OIDC_ISSUER: "https://acme.okta.example/oauth2/default",
  },
};
type Option = keyof typeof CLIENTS;

function environment(stack: string | null, ...set: Option[]) {
  const root = projectWith();
  if (stack !== null)
    writeFileSync(join(root, "stack.yml"), `name: acme\n${stack}`);
  return {
    DATABASE_URL: "postgresql://api_rw:secret@postgres:5432/metrics_book",
    PUBLIC_BASE_URL: "https://metrics.example.com",
    GIT_SHA: "3b5aa24".padEnd(40, "0"),
    LOG_LEVEL: "info",
    AUTH_SECRET: "a".repeat(64),
    PROJECT_ROOT: root,
    ...Object.assign({}, ...set.map((option) => CLIENTS[option])),
  } as Record<string, string>;
}

function providers(stack: string | null, ...set: Option[]) {
  return loadConfig(environment(stack, ...set)).signInProviders;
}

describe("stack.yml sign_in", () => {
  it("turns on exactly the declared options, in the declared order", () => {
    const declared = providers(
      "sign_in:\n  providers: [oidc, microsoft]\n  oidc_label: Acme SSO\n",
      "microsoft",
      "oidc",
    );
    expect(declared.google).toBeUndefined();
    expect(declared.microsoft?.tenantId).toBe(TENANT);
    expect(declared.oidc).toMatchObject({ id: "okta", label: "Acme SSO" });
    expect(declared.order).toEqual(["oidc", "microsoft"]);
    expect(signInOrderOf(declared)).toEqual(["okta", "microsoft"]);
  });

  it("turns password on only when declared, in the declared order, with no client", () => {
    const declared = providers(
      "sign_in:\n  providers: [google, password]\n",
      "google",
    );
    expect(declared.password).toBe(true);
    expect(declared.order).toEqual(["google", "password"]);
    expect(signInOrderOf(declared)).toEqual(["google", "password"]);
    expect(providers("sign_in:\n  providers: [password]\n")).toEqual({
      password: true,
      order: ["password"],
    });
  });

  it("keeps password off without the block and when the list leaves it out", () => {
    expect(providers(null).password).toBeUndefined();
    expect(
      providers(null, "google", "microsoft", "oidc").password,
    ).toBeUndefined();
    expect(
      providers("sign_in:\n  providers: [google]\n", "google").password,
    ).toBeUndefined();
    expect(providers("sign_in:\n  providers: []\n").password).toBeUndefined();
  });

  it("starts with no option when the list is empty and no client is set", () => {
    expect(providers("sign_in:\n  providers: []\n")).toEqual({ order: [] });
  });

  it.each([
    ["google", "[]"],
    ["google", "[microsoft]"],
    ["microsoft", "[google, oidc]"],
    ["oidc", "[google]"],
  ] as const)(
    "refuses to start when %s's client is set but sign_in.providers is %s",
    (option, list) => {
      const declared = list
        .slice(1, -1)
        .split(", ")
        .filter((name) => name !== "") as Option[];
      expect(() =>
        providers(`sign_in:\n  providers: ${list}\n`, option, ...declared),
      ).toThrow(
        `${option.toUpperCase()}_CLIENT_ID and ${option.toUpperCase()}_CLIENT_SECRET are set, but stack.yml's sign_in.providers does not declare ${option}`,
      );
    },
  );

  it.each(["google", "microsoft", "oidc"] as const)(
    "refuses to start when %s is declared without its client",
    (option) => {
      expect(() => providers(`sign_in:\n  providers: [${option}]\n`)).toThrow(
        `stack.yml: sign_in.providers declares ${option}, but ${option.toUpperCase()}_CLIENT_ID and ${option.toUpperCase()}_CLIENT_SECRET are not set`,
      );
    },
  );

  it("refuses to start when only one half of a declared client is set", () => {
    const set = environment("sign_in:\n  providers: [google]\n");
    expect(() => loadConfig({ ...set, GOOGLE_CLIENT_ID: "g-id" })).toThrow(
      "GOOGLE_CLIENT_SECRET is not set, though GOOGLE_CLIENT_ID is",
    );
  });

  it("refuses an OIDC label without oidc declared", () => {
    expect(() =>
      providers(
        "sign_in:\n  providers: [google]\n  oidc_label: Acme SSO\n",
        "google",
      ),
    ).toThrow("sign_in.providers does not declare oidc");
  });

  it.each([
    ["the development sign-in", "providers: [dev]"],
    ["an unknown option", "providers: [github]"],
    ["an option twice", "providers: [google, google]"],
    ["password twice", "providers: [password, password]"],
    ["password in another case", "providers: [Password]"],
    ["five options", "providers: [google, microsoft, oidc, password, google]"],
    ["no list", "oidc_label: Acme"],
    ["another key", "providers: []\n  dev: true"],
    [
      "a label with a control character",
      'providers: [oidc]\n  oidc_label: "Acme\\u0007"',
    ],
    [
      "a label that flips its direction",
      'providers: [oidc]\n  oidc_label: "Acme\\u202eOSS"',
    ],
    [
      "an Arabic letter mark",
      'providers: [oidc]\n  oidc_label: "Acme\\u061cSSO"',
    ],
    ["a soft hyphen", 'providers: [oidc]\n  oidc_label: "Ac\\u00adme"'],
    [
      "an interlinear annotation",
      'providers: [oidc]\n  oidc_label: "Ac\\ufffame"',
    ],
    [
      "a label with a hidden character",
      'providers: [oidc]\n  oidc_label: "Ac\\u200bme"',
    ],
    [
      "a label with a line break",
      'providers: [oidc]\n  oidc_label: "Acme\\nSSO"',
    ],
    [
      "a label ending in a line break",
      'providers: [oidc]\n  oidc_label: "Acme\\n"',
    ],
    [
      "a label that starts with a space",
      'providers: [oidc]\n  oidc_label: " Acme"',
    ],
    ["an empty label", 'providers: [oidc]\n  oidc_label: ""'],
    [
      "a label over 40 characters",
      `providers: [oidc]\n  oidc_label: ${"a".repeat(41)}`,
    ],
  ])("refuses to start on %s", (_, block) => {
    expect(() => providers(`sign_in:\n  ${block}\n`, "oidc")).toThrow(
      /^stack\.yml/,
    );
  });

  it("keeps every configured option on, in Better Auth's order, without the block", () => {
    for (const stack of [null, "warehouse:\n  type: duckdb\n"]) {
      const legacy = providers(stack, "google", "microsoft", "oidc");
      expect(Object.keys(legacy).toSorted()).toEqual([
        "google",
        "microsoft",
        "oidc",
      ]);
      expect(legacy.order).toBeUndefined();
      expect(signInOrderOf(legacy)).toBeUndefined();
    }
  });

  it("is the same rule mb check applies", () => {
    const cli = JSON.parse(
      readFileSync(
        new URL(
          "../../../cli/src/metrics_book/schemas/stack.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { properties: { sign_in: unknown } };
    const words = new Set(["patternErrorMessage", "suggestion"]);
    const structural = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(structural)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(
              Object.entries(value)
                .filter(([key]) => !words.has(key))
                .map(([key, inner]) => [key, structural(inner)]),
            )
          : value;
    expect(structural(cli.properties.sign_in)).toEqual(
      structural(SIGN_IN_SCHEMA),
    );
  });
});

describe("the sign-in page's buttons", () => {
  const ALL = [{ id: "okta" }, { id: "google" }, { id: "microsoft" }];

  it("follow the declaration and drop what it leaves out", () => {
    expect(inOrder(ALL, ["microsoft", "okta"])).toEqual([
      { id: "microsoft" },
      { id: "okta" },
    ]);
    expect(inOrder(ALL, [])).toEqual([]);
  });

  it("keep Better Auth's order without a declaration", () => {
    expect(inOrder(ALL, undefined)).toEqual(ALL);
  });
});
