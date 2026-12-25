/**
 * `policy:` on an app's permission, against the Cerbos the stack runs: the
 * project's own file narrows what the roles give and never widens it
 * (docs/specs/2026-12-23-what-an-action-can-do.md, R2).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { decideApps, openApps } from "./apps.js";

/** A policy of one permission: `condition` on top of whatever the roles give. */
const ownPolicy = (name: string, roles: string, condition: string) => `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${name}
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [${roles}]
      condition:
        match:
          expr: >-
            ${condition}
`;

const purchasing = (
  policies: Record<string, string | undefined>,
): ProjectApp => ({
  name: "purchasing",
  label: "Purchasing",
  owner: "supply@example.com",
  contract: "trial-1",
  origin: "https://purchasing.example.com",
  permissions: Object.fromEntries(
    Object.entries(policies).map(([name, policy]) => [
      name,
      {
        label: name,
        roles: ["buyer"],
        ...(policy !== undefined && { policy }),
      },
    ]),
  ),
  screens: {
    orders: {
      label: "Orders",
      path: "/orders",
      permission: Object.keys(policies)[0] ?? "see_orders",
    },
  },
});

const person = (over: Partial<Principal> = {}): Principal => ({
  kind: "person",
  id: "buyer-1",
  roles: ["buyer"],
  attributes: { desks: ["north"] },
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "session-1" },
  ...over,
});

let policy: ReturnType<typeof startCerbosPolicy>;
let decides: Authorizer;
beforeAll(() => {
  policy = startCerbosPolicy(
    {},
    {
      "actions/everybody.yaml": ownPolicy("everybody", '"*"', "true"),
      "actions/nobody.yaml": ownPolicy("nobody", '"*"', "false"),
      "actions/north_desk.yaml": ownPolicy(
        "north_desk",
        '"*"',
        '"north" in P.attr.desks && R.attr.app == "purchasing"',
      ),
    },
  );
  decides = createAuthorizer(policy.url);
}, 120_000);
afterAll(() => {
  policy.close();
});

const held = async (who: Principal, app: ProjectApp) =>
  (await decideApps(decides, who, [app]))[0]?.held ?? [];

describe("an app's permission with a policy of its own", () => {
  it("is held where the roles give it and the policy allows", async () => {
    const app = purchasing({ see_orders: "everybody", edit_orders: undefined });
    expect(await held(person(), app)).toEqual(["edit_orders", "see_orders"]);
  });

  it("is not held where the policy refuses, and leaves the others", async () => {
    const app = purchasing({ see_orders: undefined, edit_orders: "nobody" });
    expect(await held(person(), app)).toEqual(["see_orders"]);
  });

  it("closes the app to who is refused every permission", async () => {
    const app = purchasing({ see_orders: "nobody" });
    expect(await decideApps(decides, person(), [app])).toEqual([]);
    expect(await openApps(decides, person(), [app])).toEqual([]);
  });

  it("never gives what the roles do not, whatever the policy allows", async () => {
    const app = purchasing({ see_orders: "everybody" });
    expect(await held(person({ roles: ["viewer"] }), app)).toEqual([]);
    expect(await held(person({ kind: "service_account" }), app)).toEqual([]);
  });

  it("reads the values assigned to the person, and refuses without them", async () => {
    const app = purchasing({ see_orders: "north_desk" });
    expect(await held(person(), app)).toEqual(["see_orders"]);
    expect(
      await held(person({ attributes: { desks: ["south"] } }), app),
    ).toEqual([]);
    expect(await held(person({ attributes: {} }), app)).toEqual([]);
  });

  it("is held by nobody where the policy's file is missing", async () => {
    const app = purchasing({ see_orders: undefined, edit_orders: "not_there" });
    expect(await held(person(), app)).toEqual(["see_orders"]);
  });

  it("decides each app by its own answer in one question", async () => {
    const other: ProjectApp = {
      ...purchasing({ see_orders: "nobody" }),
      name: "receiving",
    };
    const opened = await decideApps(decides, person(), [
      purchasing({ see_orders: "everybody" }),
      other,
    ]);
    expect(opened.map(({ app, held }) => [app.name, held])).toEqual([
      ["purchasing", ["see_orders"]],
    ]);
  });

  it("answers 503, never yes, while Cerbos cannot be asked", async () => {
    const gone = createAuthorizer(new URL("http://127.0.0.1:1"));
    await expect(
      decideApps(gone, person(), [purchasing({ see_orders: "everybody" })]),
    ).rejects.toMatchObject({ status: 503 });
  });
});
