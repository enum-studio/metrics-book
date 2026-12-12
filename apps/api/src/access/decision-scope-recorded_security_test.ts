import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import {
  type AccessResource,
  type AttributeValue,
  createAuthorizer,
} from "./authorize.js";
import { SHARED_MAX_AGE_MS, withDecisionScope } from "./decision-scope.js";
import type { Principal } from "./principal.js";

// Real requests: the checks the api sent Cerbos for four pages of the
// ecommerce example (overview, profit, retention and a long guide), taken from
// Cerbos's own decision log on a dev stack, with what Cerbos answered the dev
// admin. Replayed through the authorizer with answers kept across requests,
// they must come out as Cerbos answered them, for the admin and for roles that
// are refused some of it, on the request that asks and on the ones after it.

type Recorded = {
  principal: { id: string; roles: string[]; attr: Record<string, never> };
  pages: Record<
    string,
    {
      calls: {
        resources: {
          resource: {
            kind: AccessResource["kind"];
            id: string;
            attr: Record<string, AttributeValue>;
          };
          actions: string[];
        }[];
      }[];
      expected: { k: string; i: string; a: Record<string, string> }[][];
    }
  >;
};
const recorded = JSON.parse(
  readFileSync(
    new URL("./decision-scope-recorded.json", import.meta.url),
    "utf8",
  ),
) as Recorded;

const person = (roles: string[]): Principal => ({
  kind: "person",
  id: recorded.principal.id,
  roles,
  attributes: {},
  via: "browser",
  client_id: null,
});

/** One recorded check, as the authorizer is asked: resources and the actions of each kind. */
function asked(call: Recorded["pages"][string]["calls"][number]) {
  const actions: Partial<Record<AccessResource["kind"], string[]>> = {};
  for (const { resource, actions: names } of call.resources) {
    const seen = actions[resource.kind];
    if (seen === undefined) actions[resource.kind] = names;
    else expect(names, `${resource.kind} actions in one check`).toEqual(seen);
  }
  return {
    actions,
    resources: call.resources.map(({ resource }): AccessResource => ({
      ...resource,
    })),
  };
}

it("answers a page's recorded checks as Cerbos did, then again from the store, and as Cerbos does for other roles", async () => {
  const names = Object.keys(recorded.pages);
  expect(names.length).toBeGreaterThanOrEqual(4);
  const stored = createAuthorizer(cerbosUrl(), {
    sharedMaxAgeMs: SHARED_MAX_AGE_MS,
  });
  const direct = createAuthorizer(cerbosUrl(), { sharedMaxAgeMs: 0 });
  let compared = 0;
  let refused = 0;
  for (const roles of [
    recorded.principal.roles,
    ["viewer"],
    ["finance_viewer"],
    ["nobody_has_this"],
  ]) {
    // Three reads of every page, as a person opens it again and again.
    for (let read = 0; read < 3; read++)
      for (const name of names) {
        const page = recorded.pages[name];
        if (page === undefined) throw new Error(name);
        await withDecisionScope(async () => {
          for (const [index, call] of page.calls.entries()) {
            const { actions, resources } = asked(call);
            const got = await stored.authorize(
              person(roles),
              actions,
              resources,
            );
            const want = await direct.authorize(
              person(roles),
              actions,
              resources,
            );
            expect(
              got,
              `${name} call ${String(index)} as ${roles.join()}`,
            ).toEqual(want);
            if (roles === recorded.principal.roles) {
              // What Cerbos logged for the dev admin when the api asked it.
              const logged = page.expected[index] ?? [];
              expect(
                got,
                `${name} call ${String(index)} against the recorded answer`,
              ).toEqual(
                logged.map((each) => Object.values(each.a).includes("ALLOW")),
              );
            }
            compared += got.length;
            refused += got.filter((each) => !each).length;
          }
        });
      }
  }
  // The roles that are refused some of it show the replay can tell.
  expect(compared).toBeGreaterThan(500);
  expect(refused).toBeGreaterThan(0);
});
