import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import {
  type AccessResource,
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "./authorize.js";
import type { Principal } from "./principal.js";
import {
  decideTags,
  InvalidPolicyTag,
  maskingAudit,
  POLICY_TAG_PATTERN,
} from "./policy-tags.js";
import { invalidPolicyTagRefusal } from "../services/query-masking.js";

// A container of its own serves the shipped policies, as every file here asks
// Cerbos about a tag and nothing else.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const SHIPPED = join(
  fileURLToPath(new URL("../../../../", import.meta.url)),
  "examples/ecommerce/access/policies/policy_tag.yaml",
);

/** The commented attribute example of the shipped policy, uncommented as a project would. */
function attributeExample(): string {
  const lines = readFileSync(SHIPPED, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("    # - actions"));
  expect(start).toBeGreaterThan(0);
  return `${lines
    .slice(start)
    .filter((line) => line.startsWith("    #"))
    .map((line) => line.replace("# ", ""))
    .join("\n")}\n`;
}

let shipped: PolicyCerbos;
let withExample: PolicyCerbos;
let authorizer: Authorizer;
let exampleAuthorizer: Authorizer;
beforeAll(() => {
  shipped = startCerbosPolicy({});
  withExample = startCerbosPolicy({ "policy_tag.yaml": attributeExample() });
  authorizer = createAuthorizer(shipped.url);
  exampleAuthorizer = createAuthorizer(withExample.url);
});
afterAll(() => {
  shipped.close();
  withExample.close();
});

function principal(
  roles: string[],
  options: Partial<Principal> = {},
): Principal {
  return {
    kind: "person",
    id: "policy-tags-test",
    roles,
    attributes: {},
    via: "api",
    client_id: null,
    ...options,
  };
}

/** The real authorizer, counting what reaches it. */
function counting(real: Authorizer) {
  const asked: AccessResource[][] = [];
  const spy: Authorizer = {
    hasAdminPermission: real.hasAdminPermission,
    authorize(who, action, resources, options) {
      asked.push(resources);
      return real.authorize(who, action, resources, options);
    },
  };
  return { spy, asked };
}

const sorted = (set: ReadonlySet<string>) => [...set].sort();

describe("who unmasks a policy tag", () => {
  it("lets admin unmask every tag", async () => {
    const decision = await decideTags(authorizer, principal(["admin"]), [
      "pii",
      "salary",
      "health",
    ]);
    expect(sorted(decision.unmasked)).toEqual(["health", "pii", "salary"]);
    expect(sorted(decision.masked)).toEqual([]);
  });

  it("lets <tag>_reader unmask that tag only", async () => {
    const decision = await decideTags(authorizer, principal(["pii_reader"]), [
      "pii",
      "salary",
    ]);
    expect(sorted(decision.unmasked)).toEqual(["pii"]);
    expect(sorted(decision.masked)).toEqual(["salary"]);
  });

  it("masks every tag for a viewer, an unknown role and a roleless principal", async () => {
    for (const roles of [["viewer"], ["pii"], ["pii_viewer"], []]) {
      const decision = await decideTags(authorizer, principal(roles), [
        "pii",
        "salary",
      ]);
      expect(sorted(decision.unmasked), roles.join()).toEqual([]);
      expect(sorted(decision.masked), roles.join()).toEqual(["pii", "salary"]);
    }
  });

  it("decides anonymous, service-account and impersonating principals by the same policy", async () => {
    const anonymous = principal(["viewer"], {
      kind: "anonymous",
      id: "anonymous",
    });
    expect(
      sorted((await decideTags(authorizer, anonymous, ["pii"])).masked),
    ).toEqual(["pii"]);
    const service = principal(["pii_reader"], {
      kind: "service_account",
      id: "reports",
    });
    expect(
      sorted(
        (await decideTags(authorizer, service, ["pii", "salary"])).unmasked,
      ),
    ).toEqual(["pii"]);
    const exporter = principal(["viewer"], {
      kind: "service_account",
      id: "sync",
    });
    expect(
      sorted((await decideTags(authorizer, exporter, ["pii"])).masked),
    ).toEqual(["pii"]);
    const impersonated = principal(["pii_reader"], {
      impersonation: {
        id: "00000000-0000-4000-8000-000000000000",
        actor_person_id: "admin-person",
        actor_session_id: "admin-session",
        expires_at: "2099-01-01T00:00:00.000Z",
      },
    });
    expect(
      sorted((await decideTags(authorizer, impersonated, ["pii"])).unmasked),
    ).toEqual(["pii"]);
  });

  it("grants a tag by attribute once a project uncomments the shipped example", async () => {
    const hr = principal(["viewer"], { attributes: { department: ["hr"] } });
    const sales = principal(["viewer"], {
      attributes: { department: ["sales"] },
    });
    const bare = principal(["viewer"]);
    const tags = ["pii", "salary"];
    const decision = await decideTags(exampleAuthorizer, hr, tags);
    expect(sorted(decision.unmasked)).toEqual(["pii"]);
    expect(sorted(decision.masked)).toEqual(["salary"]);
    expect(
      sorted((await decideTags(exampleAuthorizer, sales, tags)).unmasked),
    ).toEqual([]);
    expect(
      sorted((await decideTags(exampleAuthorizer, bare, tags)).unmasked),
    ).toEqual([]);
    // Shipped as a comment, the same person is masked.
    expect(sorted((await decideTags(authorizer, hr, tags)).unmasked)).toEqual(
      [],
    );
  });
});

describe("how the decision is asked", () => {
  it("asks Cerbos once for every tag, each tag once", async () => {
    const { spy, asked } = counting(authorizer);
    const decision = await decideTags(spy, principal(["pii_reader"]), [
      "pii",
      "salary",
      "pii",
      "health",
      "salary",
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.map((each) => each.id)).toEqual([
      "pii",
      "salary",
      "health",
    ]);
    expect(asked[0]?.every((each) => each.kind === "policy_tag")).toBe(true);
    expect(asked[0]?.map((each) => each.attr)).toEqual([
      { tag: "pii" },
      { tag: "salary" },
      { tag: "health" },
    ]);
    expect(sorted(decision.unmasked)).toEqual(["pii"]);
    expect(sorted(decision.masked)).toEqual(["health", "salary"]);
  });

  it("asks more than 50 tags in batches of 50, as one decision", async () => {
    const { spy, asked } = counting(authorizer);
    const tags = Array.from(
      { length: 120 },
      (_, index) => `tag_${String(index)}`,
    );
    const decision = await decideTags(spy, principal(["tag_7_reader"]), [
      ...tags,
      "tag_7",
    ]);
    expect(asked.map((batch) => batch.length)).toEqual([50, 50, 20]);
    expect(asked.flat().map((each) => each.id)).toEqual(tags);
    expect(sorted(decision.unmasked)).toEqual(["tag_7"]);
    expect(decision.masked.size).toBe(119);
  });

  it("makes no call for an empty list", async () => {
    const { spy, asked } = counting(authorizer);
    const decision = await decideTags(spy, principal(["admin"]), []);
    expect(asked).toHaveLength(0);
    expect(decision.unmasked.size + decision.masked.size).toBe(0);
  });

  it("throws when Cerbos cannot decide, and never unmasks", async () => {
    const down = createAuthorizer(new URL("http://127.0.0.1:1"));
    await expect(
      decideTags(down, principal(["admin"]), ["pii"]),
    ).rejects.toBeInstanceOf(AuthorizerUnavailable);
  });

  it("refuses a name the catalog could not hold before asking Cerbos", async () => {
    const { spy, asked } = counting(authorizer);
    for (const bad of [
      "PII",
      "1pii",
      "p ii",
      "pii-x",
      "",
      "a".repeat(64),
      "pii\n",
      "é",
    ]) {
      await expect(
        decideTags(spy, principal(["admin"]), ["pii", bad]),
      ).rejects.toBeInstanceOf(InvalidPolicyTag);
    }
    expect(asked).toHaveLength(0);
    expect(POLICY_TAG_PATTERN.test("a".repeat(63))).toBe(true);
    // A service answers with the tag and the check to run, never a retry.
    expect(invalidPolicyTagRefusal(new InvalidPolicyTag("PII"))).toMatchObject({
      status: 503,
      code: "unavailable",
      field: "policy_tags",
      value: "PII",
      retryAfter: undefined,
      suggestion: expect.stringContaining("mb check") as unknown,
    });
  });

  it("records both lists, sorted, for the audit row", async () => {
    const decision = await decideTags(authorizer, principal(["pii_reader"]), [
      "salary",
      "pii",
      "health",
    ]);
    expect(maskingAudit(decision)).toEqual({
      unmasked: ["pii"],
      masked: ["health", "salary"],
    });
  });
});
