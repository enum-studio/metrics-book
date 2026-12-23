import { afterEach, beforeEach, expect, it } from "vitest";
import {
  approveLogin,
  startCliStack,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { START_LIMIT_MS } from "../../test/policies-before.js";

let current: CliStack;
beforeEach(async () => {
  current = await startCliStack({ access: true });
}, START_LIMIT_MS);
afterEach(async () => {
  await current.close();
});
it("uses the explicit access grant for owners and titles and the read login for personal follows", async () => {
  const admin = await current.deviceIdentity("admin");
  const member = await current.deviceIdentity("viewer");
  for (const args of [
    ["owners", "set", current.metric, "person@example.com"],
    ["owners", "unset", current.metric],
    ["access", "title", "person@example.com", "Finance lead"],
  ]) {
    const denied = await current.run([...args, "--json"], admin);
    expect(denied.exitCode).toBe(1);
    expect(denied.document).toMatchObject({
      refusals: [{ code: "access.scope_required" }],
    });
  }
  expect(
    (
      await approveLogin(
        current,
        "admin",
        ["login", "--scopes", "access:write", "--json"],
        admin,
      )
    ).exitCode,
  ).toBe(0);
  const invited = await current.run(
    [
      "access",
      "assignments",
      "create",
      "--email",
      "person@example.com",
      "--provider",
      "dev",
      "--role",
      "sales_viewer",
      "--json",
    ],
    admin,
  );
  expect(invited.exitCode, invited.stdout).toBe(0);
  for (const args of [
    ["owners", "set", current.metric, "person@example.com"],
    ["access", "title", "person@example.com", "Finance lead"],
    ["follow", current.metric],
  ]) {
    const changed = await current.run([...args, "--json"], admin);
    expect(changed.exitCode, changed.stdout).toBe(0);
    expect(changed.document).toMatchObject({
      applied: true,
      affected_count: 1,
    });
  }
  expect(
    (
      await current.run(
        ["access", "title", "person@example.com", "", "--json"],
        admin,
      )
    ).document,
  ).toMatchObject({
    refusals: [
      {
        field: "title",
        value: "",
        rule: "a nonblank title of 1-80 characters without controls",
      },
    ],
  });
  const ownerEntry: unknown = expect.objectContaining({
    metric: current.metric,
    owner: { email: "person@example.com", name: null, title: "Finance lead" },
  });
  const ownerEntries: unknown = expect.arrayContaining([ownerEntry]);
  expect(
    (await current.run(["owners", "list", "--json"], admin)).document,
  ).toMatchObject({ data: { metrics: ownerEntries } });
  const owners = await current.run(
    ["owners", "list", current.metric, "--json"],
    admin,
  );
  expect(owners.exitCode, owners.stdout).toBe(0);
  expect(owners.document).toMatchObject({
    data: {
      owner: { email: "person@example.com", title: "Finance lead" },
      following: true,
      follower_count: 1,
    },
  });
  expect(
    (await current.run(["follows", "--json"], admin)).document,
  ).toMatchObject({ data: { metrics: [current.metric] } });
  expect(
    (await current.run(["unfollow", current.metric, "--json"], admin)).document,
  ).toMatchObject({ applied: true, affected_count: 1 });
  expect(
    (await current.run(["follows", "--json"], admin)).document,
  ).toMatchObject({ data: { metrics: [] } });
  expect(
    (await current.run(["owners", "unset", current.metric, "--json"], admin))
      .document,
  ).toMatchObject({ applied: true, affected_count: 1 });
  expect(
    (await current.run(["owners", "unset", current.metric, "--json"], admin))
      .document,
  ).toMatchObject({ applied: true, affected_count: 0 });
  expect(
    (
      await approveLogin(
        current,
        "viewer",
        ["login", "--scopes", "access:write", "--json"],
        member,
      )
    ).exitCode,
  ).toBe(0);
  expect(
    (
      await current.run(
        ["access", "title", "person@example.com", "Lead", "--json"],
        member,
      )
    ).exitCode,
  ).toBe(1);
  expect(
    (await current.run(["owners", "list", "missing.metric", "--json"], member))
      .exitCode,
  ).toBe(1);
});
