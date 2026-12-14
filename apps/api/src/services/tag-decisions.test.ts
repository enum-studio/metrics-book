import { describe, expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { tagPolicy, type TagPolicy } from "./masking.js";
import { readTagDecisions } from "./query-masking.js";

const principal: Principal = {
  kind: "person",
  id: "reader",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
} as Principal;

function tagAuthorizer(unmasked: Set<string>) {
  const asked: string[][] = [];
  const authorizer = {
    authorize(
      _principal: Principal,
      _action: string,
      resources: { id: string }[],
    ) {
      asked.push(resources.map(({ id }) => id));
      return Promise.resolve(resources.map(({ id }) => unmasked.has(id)));
    },
  } as unknown as Authorizer;
  return { authorizer, asked };
}

/** A tag catalog as masking reads it: a digest and its snapshot's policies. */
const catalog = (digest: string, policies = new Map<string, TagPolicy>()) => ({
  digest,
  policies,
});

describe("readTagDecisions", () => {
  it("masks by the policies of the catalog each query was masked by", async () => {
    const { authorizer, asked } = tagAuthorizer(new Set(["finance"]));
    const decide = readTagDecisions(authorizer, principal);
    const old = catalog(
      "old",
      new Map([
        [
          "pii",
          tagPolicy("pii", null, { mask: "null", aggregates: "allowed" }),
        ],
      ]),
    );
    // A catalog sync tightened pii: its new catalog read the new policy in
    // the same snapshot as its digest.
    const current = catalog(
      "new",
      new Map([["pii", tagPolicy("pii", null, { mask: "deny" })]]),
    );
    const before = await decide(["pii", "finance"], old);
    const after = await decide(["pii"], current);
    // A tag without a policy_tag node in the snapshot reads as deny.
    const missing = await decide(["orphan"], current);
    expect(before.get("pii")).toMatchObject({ policy: { mask: "null" } });
    expect(before.get("finance")).toEqual({ unmasked: true });
    expect(after.get("pii")).toMatchObject({ policy: { mask: "deny" } });
    expect(missing.get("orphan")).toMatchObject({ policy: { mask: "deny" } });
    expect(asked).toEqual([["pii", "finance"], ["orphan"]]);
  });

  it("decides each tag and reads each masked policy once per read", async () => {
    const { authorizer, asked } = tagAuthorizer(new Set(["finance"]));
    const read: string[][] = [];
    const decide = readTagDecisions(authorizer, principal, (tags) => {
      read.push([...tags]);
      return Promise.resolve(new Map());
    });
    const [one, two] = await Promise.all([
      decide(["pii", "finance"], catalog("d1")),
      decide(["pii"], catalog("d1")),
    ]);
    const three = await decide(["finance", "pii"], catalog("d1"));
    expect(asked).toEqual([["pii", "finance"]]);
    expect(read).toEqual([["pii"]]);
    expect(one.get("finance")).toEqual({ unmasked: true });
    expect(one.get("pii")).toMatchObject({ unmasked: false });
    // A query gets the tags it asked for, never another query's.
    expect([...two.keys()]).toEqual(["pii"]);
    expect([...three.keys()]).toEqual(["finance", "pii"]);
  });

  it("asks Cerbos again after a failed decision", async () => {
    let fail = true;
    const authorizer = {
      authorize(_p: Principal, _a: string, resources: unknown[]) {
        if (fail) return Promise.reject(new Error("cerbos down"));
        return Promise.resolve(resources.map(() => true));
      },
    } as unknown as Authorizer;
    const decide = readTagDecisions(authorizer, principal, () =>
      Promise.resolve(new Map()),
    );
    await expect(decide(["pii"], catalog("d1"))).rejects.toMatchObject({
      reason: new Error("cerbos down"),
    });
    fail = false;
    expect((await decide(["pii"], catalog("d1"))).get("pii")).toEqual({
      unmasked: true,
    });
  });

  it("shares an injected policy only under the catalog digest it was read for", async () => {
    const { authorizer, asked } = tagAuthorizer(new Set());
    // The policy tightens between the read's queries: a catalog sync landed.
    let attrs: Record<string, unknown> = {
      mask: "null",
      aggregates: "allowed",
    };
    const decide = readTagDecisions(authorizer, principal, (tags) =>
      Promise.resolve(
        new Map(tags.map((tag) => [tag, tagPolicy(tag, null, attrs)])),
      ),
    );
    const before = await decide(["fin"], catalog("old"));
    attrs = {};
    const after = await decide(["fin"], catalog("new"));
    const again = await decide(["fin"], catalog("old"));
    expect(before.get("fin")).toMatchObject({ policy: { mask: "null" } });
    // The query masked by the new catalog applies the new policy.
    expect(after.get("fin")).toMatchObject({ policy: { mask: "deny" } });
    expect(again.get("fin")).toMatchObject({ policy: { mask: "null" } });
    // Cerbos was asked once: its answer depends on the reader and the tag.
    expect(asked).toEqual([["fin"]]);
  });

  it("refuses a malformed tag only for the query that names it", async () => {
    const { authorizer, asked } = tagAuthorizer(new Set(["pii"]));
    const decide = readTagDecisions(authorizer, principal, () =>
      Promise.resolve(new Map()),
    );
    const [bad, good] = await Promise.allSettled([
      decide(["pii", "Bad-Tag"], catalog("d1")),
      decide(["pii"], catalog("d1")),
    ]);
    expect(bad).toMatchObject({
      status: "rejected",
      reason: { reason: { name: "InvalidPolicyTag" } },
    });
    expect(good).toMatchObject({ status: "fulfilled" });
    expect(asked).toEqual([["pii"]]);
  });
});
