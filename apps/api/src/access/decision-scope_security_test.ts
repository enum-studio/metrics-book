import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { parse } from "yaml";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import {
  type AccessResource,
  AuthorizerUnavailable,
  createAuthorizer,
} from "./authorize.js";
import { MAX_AGE_MS, withDecisionScope } from "./decision-scope.js";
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

type Asked = { resources: { resource: { id: string }; actions: string[] }[] };

async function counted() {
  const checks: Asked[] = [];
  const state = { failing: false };
  const proxy = createServer((incoming, outgoing) => {
    const body: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => body.push(chunk));
    incoming.on("end", () => {
      const sent = Buffer.concat(body);
      if (incoming.url?.includes("/check/resources"))
        checks.push(JSON.parse(sent.toString()) as Asked);
      if (state.failing) {
        outgoing.writeHead(500).end();
        return;
      }
      const relay = request(
        new URL(incoming.url ?? "/", cerbosUrl()),
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        },
      );
      relay.on("error", (error) => outgoing.destroy(error));
      relay.end(sent);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  onTestFinished(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) =>
      proxy.close(() => {
        resolve();
      }),
    );
  });
  return {
    authorizer: createAuthorizer(
      new URL(`http://127.0.0.1:${String(address.port)}`),
    ),
    checks,
    state,
  };
}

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
