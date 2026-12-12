import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  type AuthChanges,
  createCredentialHold,
  credentialKey,
} from "./credential-hold.js";

const person = (): Principal => ({
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: { region: ["north"] },
  via: "browser",
  client_id: null,
});

/** A change reader whose committed changes a test advances by hand. */
function changes() {
  let changed = 0;
  const reads: (string | undefined)[] = [];
  const read: AuthChanges = (earlier) => {
    reads.push(earlier?.snapshot);
    return Promise.resolve({
      mark: { domain: "auth", snapshot: String(changed), horizon: "1:0" },
      unchanged: earlier?.snapshot === String(changed),
    });
  };
  return {
    read,
    reads,
    change() {
      changed++;
    },
  };
}

describe("a held credential", () => {
  it("is used while nothing changed, its own end and the age limit allow", async () => {
    const auth = changes();
    let now = 1_000;
    const hold = createCredentialHold(auth.read, () => now);
    const key = credentialKey("session", "cookie");
    const first = await hold.check(key);
    expect(first.principal).toBeUndefined();
    hold.keep(key, first.mark, first.at, person(), 50_000);
    now = 2_000;
    expect((await hold.check(key)).principal).toEqual(person());
    // Each check reads once, naming the mark it holds.
    expect(auth.reads).toEqual([undefined, "0"]);
    // A change since the mark: resolved again.
    auth.change();
    expect((await hold.check(key)).principal).toBeUndefined();
    expect(hold.size).toBe(0);
  });

  it("is not used at its own end or past the age limit", async () => {
    const auth = changes();
    let now = 0;
    const hold = createCredentialHold(auth.read, () => now);
    const key = credentialKey("token", "api", "t");
    const checked = await hold.check(key);
    hold.keep(key, checked.mark, checked.at, person(), 10_000);
    now = 10_000;
    expect((await hold.check(key)).principal).toBeUndefined();
    const again = await hold.check(key);
    hold.keep(key, again.mark, again.at, person(), 1_000_000);
    now = 10_000 + 60_000;
    expect((await hold.check(key)).principal).toBeUndefined();
  });

  it("holds people only, never a credential already ended", async () => {
    const auth = changes();
    const hold = createCredentialHold(auth.read, () => 5_000);
    const checked = await hold.check("k");
    hold.keep(
      "k",
      checked.mark,
      checked.at,
      { ...person(), kind: "service_account" },
      9_000,
    );
    hold.keep("e", checked.mark, checked.at, person(), 5_000);
    expect(hold.size).toBe(0);
  });

  it("gives each request its own principal", async () => {
    const auth = changes();
    const hold = createCredentialHold(auth.read, () => 0);
    const resolved = person();
    const checked = await hold.check("k");
    hold.keep("k", checked.mark, checked.at, resolved, 9_000);
    // A request narrows its own principal after the resolve.
    resolved.roles = ["admin"];
    const one = (await hold.check("k")).principal;
    const two = (await hold.check("k")).principal;
    expect(one).toEqual(person());
    expect(one).not.toBe(two);
    if (one === undefined || two === undefined) throw new Error("held");
    one.roles = ["narrowed"];
    (one.attributes.region as string[]).push("south");
    expect(two).toEqual(person());
    expect((await hold.check("k")).principal).toEqual(person());
  });

  it("fails a request whose change read fails, and holds nothing", async () => {
    const hold = createCredentialHold(() =>
      Promise.reject(new Error("database down")),
    );
    await expect(hold.check("k")).rejects.toThrow("database down");
    expect(hold.size).toBe(0);
  });

  it("keys a digest that names neither the kind nor the credential", () => {
    const key = credentialKey("session", "secret-cookie");
    expect(key).not.toContain("secret");
    expect(key).not.toBe(credentialKey("token", "secret-cookie"));
  });
});
