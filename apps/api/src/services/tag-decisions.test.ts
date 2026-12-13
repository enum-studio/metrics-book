import { describe, expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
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

describe("readTagDecisions", () => {
  it("decides each tag and reads each masked policy once per read", async () => {
    const { authorizer, asked } = tagAuthorizer(new Set(["finance"]));
    const read: string[][] = [];
    const decide = readTagDecisions(authorizer, principal, (tags) => {
      read.push([...tags]);
      return Promise.resolve(new Map());
    });
    const [one, two] = await Promise.all([
      decide(["pii", "finance"]),
      decide(["pii"]),
    ]);
    const three = await decide(["finance", "pii"]);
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
    await expect(decide(["pii"])).rejects.toMatchObject({
      reason: new Error("cerbos down"),
    });
    fail = false;
    expect((await decide(["pii"])).get("pii")).toEqual({ unmasked: true });
  });
});
