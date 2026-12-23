import { readFile, writeFile } from "node:fs/promises";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  approveLogin,
  curationProbe,
  opsTestQuery,
  startCliStack,
  type CliStack,
  type CliIdentity,
} from "../../test/cli/cli-stack.js";
import { policiesBefore, START_LIMIT_MS } from "../../test/policies-before.js";

let stack: CliStack | undefined;
let commandSentinel: string | undefined;
afterEach(async () => {
  curationProbe.dropReply = false;
  await stack?.close();
  if (commandSentinel && existsSync(commandSentinel))
    unlinkSync(commandSentinel);
  commandSentinel = undefined;
});
const section = z.object({
  sections: z.array(
    z.object({
      revision: z.string(),
      items: z.array(z.object({ id: z.string() })),
    }),
  ),
});
const clear = "teams clear viewer --expect-revision 1";
const anyString: unknown = expect.any(String);
function run(args: string, identity: CliIdentity) {
  if (!stack) throw new Error("CLI fixture is missing");
  return stack.run(["curation", ...args.split(" "), "--json"], identity);
}
function login(
  identity: CliIdentity,
  role: "admin" | "viewer",
  scope = "access:write",
) {
  if (!stack) throw new Error("CLI fixture is missing");
  const args = ["login", "--scopes", scope, "--json"];
  return approveLogin(stack, role, args, identity);
}

it("reads with the read login, applies once after a lost reply, and clears repeatably", async () => {
  const current = await startCliStack({ access: true, teams: ["viewer"] });
  stack = current;
  const admin = await current.deviceIdentity("admin");
  const member = await current.deviceIdentity("viewer");
  const sentinel = resolve("../..", "should_never_exist");
  commandSentinel = sentinel;
  expect(existsSync(sentinel)).toBe(false);
  const credentials = join(admin.home, ".config/mb/credentials.json");
  const before = await readFile(credentials);
  const payload = join(admin.home, "home.json");
  const body = JSON.stringify({
    heading: "$(touch should_never_exist)",
    items: [{ kind: "metric", target_name: current.metric }],
  });
  await writeFile(payload, body);
  const edit = `teams edit viewer --from ${payload} --expect-revision 0`;
  const dry = await run(`${edit} --dry-run`, admin);
  expect(dry.document).toMatchObject({
    applied: false,
    authorization_checked: false,
    changed: [],
  });
  const denied = await run(edit, admin);
  expect(denied.exitCode).toBe(1);
  expect(denied.document).toMatchObject({
    refusals: [
      {
        code: "access.scope_required",
        field: "scope",
        value: "metrics:read offline_access",
        rule: "curation changes require access:write",
        suggestion: `mb login --scopes access:write --url ${current.baseUrl}`,
      },
    ],
  });
  expect((await login(admin, "admin")).exitCode).toBe(0);
  curationProbe.dropReply = true;
  const lost = await run(edit, admin);
  expect(lost.exitCode).toBe(1);
  expect(lost.document).toMatchObject({
    request_may_have_reached_server: true,
  });
  expect(existsSync(sentinel)).toBe(false);
  const view = "teams view viewer --manage";
  const snapshot = await run(view, admin);
  expect(snapshot.exitCode, snapshot.stdout).toBe(0);
  const home = section.parse(snapshot.document?.data).sections[0];
  expect(home?.revision).toBe("1");
  expect(home?.items).toHaveLength(1);
  expect((await run(edit, admin)).document).toMatchObject({
    refusals: [{ code: "access.stale_revision" }],
  });
  for (const args of ["home", "teams list", "teams view viewer"]) {
    const read = await run(args, member);
    expect(read.exitCode, read.stdout).toBe(0);
    expect(read.document).toMatchObject({
      data: { fallback: false, sections: [{ role: "viewer", item_count: 1 }] },
    });
  }
  expect((await run("teams list --manage --limit 1", admin)).exitCode).toBe(0);
  const audit = await current.run(["ops", "audit", "--json"], admin);
  expect(audit.exitCode, audit.stdout).toBe(0);
  expect(JSON.stringify(audit.document)).toContain("access_curation_replace");
  const events = await opsTestQuery(
    current,
    "select request_id,via,decision from audit_event where action='access_curation_replace' and decision='allow'",
  );
  expect(events.rows).toEqual([
    { request_id: anyString, via: "cli", decision: "allow" },
  ]);
  for (const affected_count of [1, 0]) {
    const result = await run(clear, admin);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.document).toMatchObject({
      applied: true,
      revision: "2",
      affected_count,
      changed: [],
    });
  }
  expect((await run("home", member)).document).toMatchObject({
    data: { fallback: true, sections: [] },
  });
  expect(await readFile(payload, "utf8")).toBe(body);
  expect(await readFile(credentials)).toEqual(before);
});

describe("a policy that denies restricted datasets", () => {
  const policies = policiesBefore({
    restrictedDenied: {
      "dataset.yaml": `
    - actions: [describe, query]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: has(R.attr.restricted) && R.attr.restricted == true
`,
    },
  });
  let current: CliStack;
  beforeEach(async () => {
    current = await startCliStack({
      access: true,
      teams: ["viewer"],
      cerbosUrl: policies.url("restrictedDenied"),
    });
    stack = current;
  }, START_LIMIT_MS);

  it("passes database refusals unchanged and requires a person admin with the selected grant", async () => {
    const admin = await current.deviceIdentity("admin");
    await login(admin, "admin", "ops:write");
    expect((await run(clear, admin)).document).toMatchObject({
      refusals: [{ code: "access.scope_required" }],
    });
    const service = await current.apiKey("admin");
    expect((await run(clear, service)).document).toMatchObject({
      refusals: [{ code: "access.person_required" }],
    });
    const serviceHome = await run("home", service);
    expect(serviceHome.exitCode).toBe(1);
    expect(serviceHome.document).toMatchObject({
      refusals: [{ code: "access.person_required", field: "credential" }],
    });
    const member = await current.deviceIdentity("viewer");
    await login(member, "viewer");
    expect((await run(clear, member)).document).toMatchObject({
      refusals: [{ code: "access.admin_required" }],
    });
    expect((await run("teams list --manage", member)).document).toMatchObject({
      refusals: [{ code: "access.admin_required" }],
    });
    await login(admin, "admin");
    const payload = join(admin.home, "home.json");
    const edit = `teams edit viewer --expect-revision 0 --from ${payload}`;
    for (const heading of ["", "a".repeat(81)]) {
      await writeFile(payload, JSON.stringify({ heading, items: [] }));
      const invalid = await run(edit, admin);
      expect(invalid.exitCode).toBe(1);
      expect(invalid.document).toMatchObject({
        refusals: [
          {
            code: "curation.invalid_home",
            field: "heading",
            value: heading,
            rule: anyString,
            suggestion: anyString,
          },
        ],
      });
    }
    let hiddenRefusal: unknown;
    for (const target_name of [current.hiddenMetric, "missing.total_sales"]) {
      await writeFile(
        payload,
        JSON.stringify({ items: [{ kind: "metric", target_name }] }),
      );
      const hidden = await run(edit, admin);
      expect(hidden.exitCode, hidden.stdout).toBe(1);
      expect(hidden.document).toMatchObject({
        refusals: [
          {
            code: "curation.target_unavailable",
            field: "target",
            value: null,
            rule: "No team, metric, area or report by that name is available to you.",
            suggestion:
              "Use a team role, dataset.metric, an area name or a report path available to you.",
          },
        ],
      });
      if (hiddenRefusal === undefined)
        hiddenRefusal = hidden.document?.refusals;
      else expect(hidden.document?.refusals).toEqual(hiddenRefusal);
    }
  });
});
