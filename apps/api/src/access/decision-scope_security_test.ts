import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { countingCerbos } from "../../test/cerbos-counting-proxy.js";
import { type AccessResource, AuthorizerUnavailable } from "./authorize.js";
import {
  createSharedDecisions,
  MAX_AGE_MS,
  SHARED_MAX_AGE_MS,
  withDecisionScope,
} from "./decision-scope.js";
import type { Principal } from "./principal.js";

// A request asks Cerbos each question once (decision-scope.ts). Real Cerbos
// answers through a proxy that counts the checks it relays and can refuse
// them: inside a request's scope a repeated question takes the first answer,
// and that answer is the one Cerbos gives when asked every time; a changed
// principal or resource, another request, an old answer, a failed check and
// the sync lane all ask again.

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * `shared` is how long a decision may come from an earlier request. Off for
 * the request-scope tests below, which count every check; the tests of the
 * store itself ask for it.
 */
const counted = countingCerbos;

const person = (roles: string[], attributes = {}): Principal => ({
  kind: "person",
  id: "decision-scope-test",
  roles,
  attributes,
  via: "browser",
  client_id: null,
});
const dataset = (id: string, attr = {}): AccessResource => ({
  kind: "dataset",
  id,
  attr,
});
const DATASETS = ["ecommerce_sales", "ecommerce_profit", "ecommerce_marketing"];
const ROLES = [["viewer"], ["finance_viewer"], ["admin"], ["nobody_has_this"]];
const ACTIONS = ["describe", "query"];

it("answers every repeated question as Cerbos does when asked each time, with one check for each new one", async () => {
  const { authorizer, checks } = await counted();
  const seen = new Set<boolean>();
  for (const roles of ROLES)
    for (const action of ACTIONS) {
      const resources = DATASETS.map((name) => dataset(name));
      const asked = await authorizer.authorize(
        person(roles),
        action,
        resources,
      );
      const before = checks.length;
      const answered = await withDecisionScope(async () => {
        const first = await authorizer.authorize(
          person(roles),
          action,
          resources,
        );
        // One at a time, as each of a page's queries asks for its dataset.
        const again = [];
        for (const resource of resources)
          again.push(
            ...(await authorizer.authorize(person(roles), action, [resource])),
          );
        return { first, again };
      });
      expect(answered.first).toEqual(asked);
      expect(answered.again).toEqual(asked);
      expect(checks.length - before).toBe(1);
      for (const each of asked) seen.add(each);
    }
  // The grid holds allows and denies, so both are remembered alike.
  expect([...seen].sort()).toEqual([false, true]);
});

it("asks every time outside a request's scope, and each request on its own", async () => {
  const { authorizer, checks } = await counted();
  const ask = () =>
    authorizer.authorize(person(["viewer"]), "query", [
      dataset("ecommerce_sales"),
    ]);
  await ask();
  await ask();
  expect(checks).toHaveLength(2);
  await withDecisionScope(ask);
  await withDecisionScope(ask);
  expect(checks).toHaveLength(4);
  // Concurrent requests keep their own scopes too.
  await Promise.all([withDecisionScope(ask), withDecisionScope(ask)]);
  expect(checks).toHaveLength(6);
});

it("asks again for a changed role, principal attribute, resource attribute or action", async () => {
  const { authorizer, checks } = await counted();
  await withDecisionScope(async () => {
    const sales = dataset("ecommerce_sales");
    await authorizer.authorize(person(["viewer"]), "query", [sales]);
    await authorizer.authorize(person(["viewer", "finance_viewer"]), "query", [
      sales,
    ]);
    await authorizer.authorize(
      person(["viewer"], { region: ["DK"] }),
      "query",
      [sales],
    );
    await authorizer.authorize(person(["viewer"]), "query", [
      dataset("ecommerce_sales", { tags: ["finance"] }),
    ]);
    await authorizer.authorize(person(["viewer"]), "describe", [sales]);
    expect(checks).toHaveLength(5);
    // Each of them again: all remembered.
    await authorizer.authorize(person(["viewer"]), "query", [sales]);
    await authorizer.authorize(person(["viewer"]), "describe", [sales]);
    expect(checks).toHaveLength(5);
  });
});

it("sends only the questions not yet answered, in one check", async () => {
  const { authorizer, checks } = await counted();
  const viewer = person(["viewer"]);
  const expected = await authorizer.authorize(
    viewer,
    { dataset: ["describe", "query"] },
    DATASETS.map((name) => dataset(name)),
  );
  await withDecisionScope(async () => {
    await authorizer.authorize(viewer, "query", [dataset("ecommerce_sales")]);
    const mixed = await authorizer.authorize(
      viewer,
      { dataset: ["describe", "query"] },
      DATASETS.map((name) => dataset(name)),
    );
    expect(mixed).toEqual(expected);
    expect(checks).toHaveLength(3);
    expect(
      checks[2]?.resources.map(({ resource, actions }) => [
        resource.id,
        actions,
      ]),
    ).toEqual([
      ["ecommerce_sales", ["describe"]],
      ["ecommerce_profit", ["describe", "query"]],
      ["ecommerce_marketing", ["describe", "query"]],
    ]);
  });
});

it("shares one check between concurrent askers of the same question", async () => {
  const { authorizer, checks } = await counted();
  const answers = await withDecisionScope(() =>
    Promise.all(
      Array.from({ length: 5 }, () =>
        authorizer.authorize(person(["viewer"]), "query", [
          dataset("ecommerce_sales"),
        ]),
      ),
    ),
  );
  expect(new Set(answers.map((each) => JSON.stringify(each))).size).toBe(1);
  expect(checks).toHaveLength(1);
});

it("sends the questions a request asks at once in one check, answered as asked alone", async () => {
  const { authorizer, checks } = await counted();
  const viewer = person(["finance_viewer"]);
  const tag = (name: string): AccessResource => ({
    kind: "policy_tag",
    id: name,
    attr: { tag: name },
  });
  const ask = () =>
    Promise.all([
      authorizer.authorize(
        viewer,
        "describe",
        DATASETS.map((name) => dataset(name)),
      ),
      authorizer.authorize(
        viewer,
        "query",
        DATASETS.map((name) => dataset(name)),
      ),
      authorizer.authorize(viewer, "unmask", [tag("pii"), tag("finance")]),
    ]);
  const alone = await ask();
  expect(checks).toHaveLength(3);
  const together = await withDecisionScope(ask);
  expect(together).toEqual(alone);
  expect(checks).toHaveLength(4);
  expect(
    checks[3]?.resources.map(({ resource, actions }) => [resource.id, actions]),
  ).toEqual([
    ...DATASETS.map((name) => [name, ["describe", "query"]]),
    ["pii", ["unmask"]],
    ["finance", ["unmask"]],
  ]);
});

it("sends each principal's questions in a check of its own", async () => {
  const { authorizer, checks } = await counted();
  const resources = DATASETS.map((name) => dataset(name));
  const ask = () =>
    Promise.all(
      ROLES.map((roles) =>
        authorizer.authorize(person(roles), "query", resources),
      ),
    );
  const alone = await ask();
  const together = await withDecisionScope(ask);
  expect(together).toEqual(alone);
  // Asked alone, then together: one check per principal each time.
  expect(checks).toHaveLength(2 * ROLES.length);
  expect(new Set(alone.flat())).toEqual(new Set([true, false]));
});

it("splits what it sends at Cerbos's resource limit and by kind and id", async () => {
  const { authorizer, checks } = await counted();
  const viewer = person(["viewer"]);
  const many = Array.from({ length: 120 }, (_, index) =>
    dataset(`ecommerce_extra_${String(index)}`),
  );
  const ask = () =>
    Promise.all([
      authorizer.authorize(viewer, "query", many.slice(0, 50)),
      authorizer.authorize(viewer, "query", many.slice(50, 100)),
      authorizer.authorize(viewer, "query", many.slice(100)),
      // The same kind and id with other attributes is another question.
      authorizer.authorize(viewer, "query", [dataset("ecommerce_sales")]),
      authorizer.authorize(viewer, "query", [
        dataset("ecommerce_sales", { restricted: true }),
      ]),
    ]);
  const alone = await ask();
  const before = checks.length;
  const together = await withDecisionScope(ask);
  expect(together).toEqual(alone);
  const sent = checks.slice(before);
  expect(
    sent.map((each) => each.resources.length).sort((a, b) => b - a),
  ).toEqual([50, 50, 21, 1]);
  for (const each of sent) {
    const ids = each.resources.map(({ resource }) => resource.id);
    expect(new Set(ids).size).toBe(ids.length);
  }
});

it("refuses every question of a failed check and keeps none of them", async () => {
  const { authorizer, checks, state } = await counted();
  const viewer = person(["viewer"]);
  const ask = () =>
    Promise.all([
      authorizer.authorize(viewer, "describe", [dataset("ecommerce_sales")]),
      authorizer.authorize(viewer, "query", [dataset("ecommerce_profit")]),
    ]);
  const expected = await ask();
  await withDecisionScope(async () => {
    state.failing = true;
    const failed = await Promise.allSettled([
      authorizer.authorize(viewer, "describe", [dataset("ecommerce_sales")]),
      authorizer.authorize(viewer, "query", [dataset("ecommerce_profit")]),
    ]);
    for (const each of failed) {
      expect(each.status).toBe("rejected");
      if (each.status === "rejected")
        expect(each.reason).toBeInstanceOf(AuthorizerUnavailable);
    }
    state.failing = false;
    expect(await ask()).toEqual(expected);
  });
  expect(checks).toHaveLength(4);
});

it("remembers no failed check: it refuses, and the next question asks again", async () => {
  const { authorizer, checks, state } = await counted();
  const ask = () =>
    authorizer.authorize(person(["viewer"]), "query", [
      dataset("ecommerce_sales"),
    ]);
  const expected = await ask();
  await withDecisionScope(async () => {
    state.failing = true;
    await expect(ask()).rejects.toBeInstanceOf(AuthorizerUnavailable);
    state.failing = false;
    expect(await ask()).toEqual(expected);
    // Once answered, it is kept.
    expect(await ask()).toEqual(expected);
  });
  expect(checks).toHaveLength(3);
});

it("asks again once an answer is older than the memo keeps it", async () => {
  const { authorizer, checks } = await counted();
  let now = 1_000_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  await withDecisionScope(async () => {
    const ask = () =>
      authorizer.authorize(person(["viewer"]), "query", [
        dataset("ecommerce_sales"),
      ]);
    await ask();
    now += MAX_AGE_MS - 1;
    await ask();
    expect(checks).toHaveLength(1);
    now += 1;
    await ask();
    expect(checks).toHaveLength(2);
  });
});

it("keeps the sync lane's own slot and deadline: it asks every time", async () => {
  const { authorizer, checks } = await counted();
  await withDecisionScope(async () => {
    const ask = () =>
      authorizer.authorize(
        person(["viewer"]),
        "query",
        [dataset("ecommerce_sales")],
        { signal: new AbortController().signal },
      );
    await ask();
    await ask();
    expect(checks).toHaveLength(2);
  });
});

it("still answers a principal with no role without asking", async () => {
  const { authorizer, checks } = await counted();
  const answer = await withDecisionScope(() =>
    authorizer.authorize(person([]), "query", [dataset("ecommerce_sales")]),
  );
  expect(answer).toEqual([false]);
  expect(checks).toHaveLength(0);
});

it("rests on a Cerbos that never reloads its policies while it runs", () => {
  // The memo is sound only while one question has one answer for the life of
  // the server (docs/decisions/access.md). Every config the core ships, and
  // so every project's (checks/cerbos.py compares it byte for byte), says so.
  for (const path of [
    "../../../../stack/cerbos/config.yaml",
    "../../../cli/src/metrics_book/assets/stack/cerbos/config.yaml",
    "../../../../examples/ecommerce/.metrics_book/stack/cerbos/config.yaml",
  ]) {
    const config = parse(
      readFileSync(new URL(path, import.meta.url), "utf8"),
    ) as {
      storage?: { driver?: string; disk?: { watchForChanges?: unknown } };
    };
    expect(config.storage?.driver, path).toBe("disk");
    expect(config.storage?.disk?.watchForChanges, path).toBe(false);
  }
});

// Answers kept across requests (decision-scope.ts, SHARED_MAX_AGE_MS): a later
// request takes the answer an earlier one got for the exact same question,
// for at most a few seconds. Every other test above turns the store off.

it("answers a later request as Cerbos does when asked each time, with no check for a question an earlier request asked", async () => {
  const { authorizer, checks } = await counted(SHARED_MAX_AGE_MS);
  const seen = new Set<boolean>();
  for (const roles of ROLES)
    for (const action of ACTIONS) {
      const resources = DATASETS.map((name) => dataset(name));
      // The authorizer without a request's scope asks Cerbos every time.
      const asked = await authorizer.authorize(
        person(roles),
        action,
        resources,
      );
      const first = await withDecisionScope(() =>
        authorizer.authorize(person(roles), action, resources),
      );
      const before = checks.length;
      const later = await withDecisionScope(() =>
        authorizer.authorize(person(roles), action, resources),
      );
      expect(first).toEqual(asked);
      expect(later).toEqual(asked);
      expect(checks.length - before).toBe(0);
      for (const each of asked) seen.add(each);
    }
  expect([...seen].sort()).toEqual([false, true]);
});

it("asks again for any change of the question, a revoked role included", async () => {
  const { authorizer, checks } = await counted(SHARED_MAX_AGE_MS);
  const sales = dataset("ecommerce_sales");
  const ask = (who: Principal, resource = sales, action = "query") =>
    withDecisionScope(() => authorizer.authorize(who, action, [resource]));
  // The same person, before and after a role is taken away: one request each.
  expect(await ask(person(["admin"]))).toEqual([true]);
  expect(await ask(person(["admin"]))).toEqual([true]);
  expect(checks).toHaveLength(1);
  expect(await ask(person(["nobody_has_this"]))).toEqual([false]);
  expect(checks).toHaveLength(2);
  expect(await ask(person(["admin"]))).toEqual([true]);
  expect(checks).toHaveLength(2);
  // Another principal id, kind, attribute, resource attribute, id or action.
  await ask({ ...person(["viewer"]), id: "someone-else" });
  await ask({ ...person(["viewer"]), kind: "service_account" });
  await ask(person(["viewer"], { region: ["DK"] }));
  await ask(person(["viewer"]), dataset("ecommerce_sales", { tags: ["x"] }));
  await ask(person(["viewer"]), dataset("ecommerce_profit"));
  await ask(person(["viewer"]), sales, "describe");
  expect(checks).toHaveLength(8);
  // Each of them, once more: kept.
  await ask(person(["viewer"]), sales, "describe");
  await ask({ ...person(["viewer"]), id: "someone-else" });
  expect(checks).toHaveLength(8);
});

it("keeps an answer no longer than SHARED_MAX_AGE_MS from when it was asked, however often it is used", async () => {
  const { authorizer, checks } = await counted(SHARED_MAX_AGE_MS);
  let now = 5_000_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const ask = () =>
    withDecisionScope(() =>
      authorizer.authorize(person(["viewer"]), "query", [
        dataset("ecommerce_sales"),
      ]),
    );
  await ask();
  now += SHARED_MAX_AGE_MS - 1_000;
  await ask();
  expect(checks).toHaveLength(1);
  // A use does not make it younger.
  now += 999;
  await ask();
  expect(checks).toHaveLength(1);
  now += 1;
  await ask();
  expect(checks).toHaveLength(2);
});

it("keeps no failed check and drops every kept answer when one fails", async () => {
  const { authorizer, checks, state } = await counted(SHARED_MAX_AGE_MS);
  const ask = (name: string) =>
    withDecisionScope(() =>
      authorizer.authorize(person(["viewer"]), "query", [dataset(name)]),
    );
  const expected = await ask("ecommerce_sales");
  expect(await ask("ecommerce_sales")).toEqual(expected);
  expect(checks).toHaveLength(1);
  state.failing = true;
  await expect(ask("ecommerce_profit")).rejects.toBeInstanceOf(
    AuthorizerUnavailable,
  );
  state.failing = false;
  // The failed question was not kept, and neither was anything before it.
  expect(await ask("ecommerce_sales")).toEqual(expected);
  expect(await ask("ecommerce_profit")).toEqual(
    await authorizer.authorize(person(["viewer"]), "query", [
      dataset("ecommerce_profit"),
    ]),
  );
  expect(checks).toHaveLength(5);
});

it("shares only a settled answer: two requests asking at once each ask", async () => {
  const { authorizer, checks } = await counted(SHARED_MAX_AGE_MS);
  const ask = () =>
    withDecisionScope(() =>
      authorizer.authorize(person(["viewer"]), "query", [
        dataset("ecommerce_sales"),
      ]),
    );
  const answers = await Promise.all([ask(), ask()]);
  expect(answers[0]).toEqual(answers[1]);
  expect(checks).toHaveLength(2);
  await ask();
  expect(checks).toHaveLength(2);
});

it("never keeps what the sync lane, decide, or a call outside a request asks", async () => {
  const { authorizer, checks } = await counted(SHARED_MAX_AGE_MS);
  const viewer = person(["viewer"]);
  const sales = dataset("ecommerce_sales");
  // Warm the store.
  await withDecisionScope(() => authorizer.authorize(viewer, "query", [sales]));
  expect(checks).toHaveLength(1);
  const syncAsk = () =>
    withDecisionScope(() =>
      authorizer.authorize(viewer, "query", [sales], {
        signal: new AbortController().signal,
      }),
    );
  await syncAsk();
  await syncAsk();
  expect(checks).toHaveLength(3);
  await authorizer.authorize(viewer, "query", [sales]);
  expect(checks).toHaveLength(4);
  await authorizer.decide?.(viewer, "query", sales);
  await authorizer.decide?.(viewer, "query", sales);
  expect(checks).toHaveLength(6);
  // The warm answer is still there for the next request.
  await withDecisionScope(() => authorizer.authorize(viewer, "query", [sales]));
  expect(checks).toHaveLength(6);
});

it("never lets the admin check read the store: each call asks Cerbos and answers as it does", async () => {
  const { authorizer, checks, plans } = await counted(SHARED_MAX_AGE_MS);
  const audit = { kind: "admin", id: "audit", attr: {} } as const;
  const actions = ["read_audit", "read_access"];
  // Warm the store with the same people's questions about the admin kind.
  for (const roles of [["admin"], ["viewer"]])
    await withDecisionScope(() =>
      authorizer.authorize(person(roles), "read_audit", [audit]),
    );
  const warm = checks.length;
  for (const [roles, allowed] of [
    [["admin"], true],
    [["viewer"], false],
  ] as const)
    for (let round = 1; round <= 2; round++) {
      const before = plans.length;
      const answer = await withDecisionScope(() =>
        authorizer.hasAdminPermission(person([...roles]), actions),
      );
      expect(answer).toBe(allowed);
      // One plan for each action, each time: nothing came from the store.
      expect(plans.length - before).toBe(actions.length);
    }
  // And it wrote nothing into the store: the same questions still hit it.
  await withDecisionScope(() =>
    authorizer.authorize(person(["admin"]), "read_audit", [audit]),
  );
  expect(checks).toHaveLength(warm);
});

it("keys an impersonated read apart from the impersonator's and answers it as the person it acts for", async () => {
  const { authorizer, checks } = await counted(SHARED_MAX_AGE_MS);
  const profit = dataset("ecommerce_profit");
  const impersonator = { ...person(["admin"]), id: "the-admin" };
  const target = { ...person(["viewer"]), id: "the-viewer" };
  // The browser read made while impersonating: the target's identity, roles
  // and attributes, and the marker that it is not the target who is reading.
  const impersonated: Principal = {
    ...target,
    impersonation: {
      id: "11111111-1111-4111-8111-111111111111",
      actor_person_id: impersonator.id,
      actor_session_id: "the-admins-session",
      expires_at: "2099-01-01T00:00:00.000Z",
    },
  };
  const ask = (who: Principal) =>
    withDecisionScope(() => authorizer.authorize(who, "query", [profit]));
  // What Cerbos says for each, asked every time.
  const own = {
    impersonator: await authorizer.authorize(impersonator, "query", [profit]),
    target: await authorizer.authorize(target, "query", [profit]),
  };
  expect(own).toEqual({ impersonator: [true], target: [false] });
  const before = checks.length;
  // The impersonator's answer is in the store; the impersonated read must not take it.
  expect(await ask(impersonator)).toEqual([true]);
  expect(checks.length - before).toBe(1);
  expect(await ask(impersonated)).toEqual([false]);
  expect(checks.length - before).toBe(2);
  // And the other way round: the impersonated answer is not the impersonator's.
  expect(await ask(impersonator)).toEqual([true]);
  expect(await ask(impersonated)).toEqual([false]);
  expect(checks.length - before).toBe(2);
});

it("keeps at most its size, oldest first, and nothing when its age is zero", () => {
  const store = createSharedDecisions(1_000, 3);
  for (const [index, key] of ["a", "b", "c", "d"].entries())
    store.keep(key, index % 2 === 0, 100 + index, 100 + index, 0);
  expect(store.size).toBe(3);
  expect(store.get("a", 110)).toBeUndefined();
  expect(store.get("b", 110)).toEqual({ at: 101, allowed: false });
  expect(store.get("d", 110)).toEqual({ at: 103, allowed: false });
  // Too old to be asked for, or too long a question: not kept.
  store.keep("old", true, 0, 5_000, 0);
  store.keep("x".repeat(5_000), true, 5_000, 5_000, 0);
  // Few characters, many bytes: kept by length, refused by bytes.
  store.keep("é".repeat(3_000), true, 5_000, 5_000, 0);
  expect(store.get("old", 5_000)).toBeUndefined();
  expect(store.size).toBe(3);
  // Gone at its age, and not before.
  expect(store.get("c", 101 + 999)).toBeDefined();
  expect(store.get("c", 102 + 1_000)).toBeUndefined();
  const off = createSharedDecisions(0, 3);
  off.keep("a", true, 1, 1, 0);
  expect(off.size).toBe(0);
  // An answer asked before a clear() is not kept after it.
  const before = store.generation;
  store.clear();
  store.keep("late", true, 100, 100, before);
  expect(store.size).toBe(0);
  store.keep("fresh", true, 100, 100, store.generation);
  expect(store.size).toBe(1);
  store.clear();
  expect(store.size).toBe(0);
});

it("rests on an api that restarts whenever Cerbos is recreated", () => {
  // An answer kept across requests is as old as SHARED_MAX_AGE_MS at most,
  // and a Cerbos recreated with other policies takes the api with it
  // (docs/decisions/access.md): compose restarts api on a recreated cerbos.
  for (const path of [
    "../../../../stack/compose.yml",
    "../../../cli/src/metrics_book/assets/compose.yml",
    "../../../../examples/ecommerce/compose.yml",
  ]) {
    const compose = parse(
      readFileSync(new URL(path, import.meta.url), "utf8"),
    ) as {
      services?: {
        api?: { depends_on?: { cerbos?: { restart?: unknown } } };
      };
    };
    expect(compose.services?.api?.depends_on?.cerbos?.restart, path).toBe(true);
  }
});

it("rests on policies that read nothing but the question: no clock", () => {
  // A kept answer is the answer to the same input, so a condition must read
  // nothing outside the input. CEL's time functions are the one way a shipped
  // policy could (a project's own policy that reads the clock is read as of
  // the first asking within SHARED_MAX_AGE_MS: docs/decisions/access.md).
  const clock =
    /\b(now|timeSince|timestamp|duration|getFullYear|getMonth|getDayOfMonth|getDayOfWeek|getDayOfYear|getDate|getHours|getMinutes|getSeconds|getMilliseconds)\s*\(/;
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(strings)
        : value !== null && typeof value === "object"
          ? Object.values(value).flatMap(strings)
          : [];
  let policies = 0;
  for (const folder of [
    "../../../../examples/ecommerce/access/policies",
    "../../../cli/src/metrics_book/assets/project/access/policies",
  ]) {
    const directory = new URL(`${folder}/`, import.meta.url);
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".yaml")) continue;
      policies++;
      const text = readFileSync(new URL(name, directory), "utf8");
      for (const each of strings(parse(text)))
        expect(each, `${folder}/${name}`).not.toMatch(clock);
    }
  }
  expect(policies).toBeGreaterThanOrEqual(28);
});

it("rests on policies whose conditions read only the question's principal and resource, through pure functions", () => {
  // The stricter half of the clock test: a condition may name the question's
  // own principal (P.id, P.roles, P.attr) and resource (R.id, R.kind, R.attr)
  // and call functions that depend on their arguments alone. Anything else
  // (the request, runtime values, auxiliary data, a function this list does
  // not name) makes a kept answer a guess, so adding one means reading
  // docs/decisions/access.md first and changing this list on purpose.
  const pure = new Set([
    "type",
    "has",
    "size",
    "hasIntersection",
    "exists",
    "all",
    "filter",
    "map",
    "substring",
    "startsWith",
    "endsWith",
    "contains",
    "matches",
  ]);
  const fields = new Set([
    "P.id",
    "P.roles",
    "P.attr",
    "R.id",
    "R.kind",
    "R.attr",
  ]);
  // Where a policy holds CEL: the strings under these keys, however deep.
  const holders = new Set([
    "condition",
    "output",
    "variables",
    "constants",
    "expr",
    "ruleActivated",
    "conditionNotMet",
  ]);
  const expressions = (value: unknown, inside = false): string[] => {
    if (typeof value === "string") return inside ? [value] : [];
    if (Array.isArray(value))
      return value.flatMap((each) => expressions(each, inside));
    if (value === null || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([key, each]) =>
      expressions(each, inside || holders.has(key)),
    );
  };
  let seen = 0;
  for (const folder of [
    "../../../../examples/ecommerce/access/policies",
    "../../../cli/src/metrics_book/assets/project/access/policies",
  ]) {
    const directory = new URL(`${folder}/`, import.meta.url);
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".yaml")) continue;
      const where = `${folder}/${name}`;
      for (const each of expressions(
        parse(readFileSync(new URL(name, directory), "utf8")),
      )) {
        seen++;
        for (const [, root, field] of each.matchAll(
          /(?<![\w.])(P|R|request|runtime|globals|G|auxData|aux_data)\.(\w+)/g,
        ))
          expect(
            fields.has(`${root ?? ""}.${field ?? ""}`),
            `${where}: ${each}`,
          ).toBe(true);
        for (const [, call] of each.matchAll(/\b([A-Za-z_]\w*)\s*\(/g))
          expect(
            pure.has(call ?? ""),
            `${where}: ${call ?? ""}( in ${each}`,
          ).toBe(true);
        expect(each, where).not.toMatch(/\b(auxData|aux_data|runtime)\b/);
      }
    }
  }
  // The shipped policies hold conditions: a walk that found none proved nothing.
  expect(seen).toBeGreaterThan(40);
});
