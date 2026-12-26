import { createServer, type AddressInfo, type Socket } from "node:net";
import { DrizzleQueryError } from "drizzle-orm";
import pg from "pg";
import { expect, it, onTestFinished, vi } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { stallingDatabase } from "../../test/stalling-database.js";
import { syncDeclaredApps } from "../auth/declared-apps.js";
import { syncServiceAccounts } from "../auth/service-accounts.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createStartPatience, isLate } from "./start-patience.js";

const never = () => {
  throw new Error("asked again");
};

function pool(url: string, deadlineMs = 200) {
  const made = deadlinedPool(url, deadlineMs, deadlineMs * 5);
  made.on("error", () => undefined);
  onTestFinished(() => made.end());
  return made;
}

it("asks a database that is slow again, and goes on with its answer", async () => {
  const holder = new pg.Client({ connectionString: superuserUrl() });
  await holder.connect();
  onTestFinished(() => holder.end());
  await holder.query("select pg_advisory_lock(hashtext('start-patience'))");
  const asked = pool(superuserUrl());
  const waits: string[] = [];
  const patience = createStartPatience((step, error) => {
    waits.push(step);
    expect(error).toMatchObject({ code: "57014" });
    if (waits.length === 2)
      void holder.query(
        "select pg_advisory_unlock(hashtext('start-patience'))",
      );
  });

  const answer = await patience.step("the signing key", async () => {
    const { rows } = await asked.query<{ done: number }>(
      "select 1 as done from pg_advisory_xact_lock(hashtext('start-patience'))",
    );
    return rows;
  });

  expect(answer).toEqual([{ done: 1 }]);
  expect(waits).toEqual(["the signing key", "the signing key"]);
});

it("ends at once on an answer: a wrong password, a missing right", async () => {
  const wrong = new URL(roleUrl("audit_writer"));
  wrong.password = "not-the-password";
  const right = pool(roleUrl("audit_writer"));
  const patience = createStartPatience(never);

  const signIn = vi.fn(() => pool(wrong.href).query("select 1"));
  await expect(patience.step("sign in", signIn)).rejects.toMatchObject({
    code: "28P01",
  });
  const read = vi.fn(() => right.query("select * from oauth_client"));
  await expect(patience.step("read", read)).rejects.toMatchObject({
    code: "42501",
  });
  expect([signIn.mock.calls.length, read.mock.calls.length]).toEqual([1, 1]);
});

it("asks again after a lost connection and a server that is not there", async () => {
  const sockets: Socket[] = [];
  const drops = createServer((socket) => {
    sockets.push(socket);
    socket.destroy();
  });
  await new Promise<void>((done) => drops.listen(0, "127.0.0.1", done));
  const { port } = drops.address() as AddressInfo;
  const url = `postgres://nobody@127.0.0.1:${String(port)}/none`;
  const waiting = vi.fn();
  const patience = createStartPatience(waiting);

  const answer = await patience.step("audit", async () => {
    if (waiting.mock.calls.length === 2) return "answered";
    // The first is cut off, the second finds nobody.
    if (waiting.mock.calls.length === 1)
      await new Promise((done) => drops.close(done));
    await pool(url).query("select 1");
    return "not reached";
  });

  expect(answer).toBe("answered");
  expect(sockets).toHaveLength(1);
});

it.each([
  [
    "service accounts",
    (each: pg.Pool) => syncServiceAccounts(each, accessWith(), [], []),
  ],
  [
    "declared apps",
    (each: pg.Pool) => syncDeclaredApps(each, accessWith(), "none", []),
  ],
])(
  "keeps no connection whose transaction for the %s got no answer",
  async (name, run) => {
    const database = await stallingDatabase(
      roleUrl("api_rw"),
      "update oauth_client",
    );
    onTestFinished(database.close);
    const made = pool(database.url);
    const kept: number[] = [];
    const patience = createStartPatience(() => {
      kept.push(made.totalCount);
      database.answer();
    });

    await patience.step(name, () => run(made));

    expect(kept).toEqual([0]);
    expect(made.idleCount).toBe(1);
  },
);

it("gives all steps one time together, then ends with the step's own error", async () => {
  const late = () => Promise.reject(new Error("Query read timeout"));
  const waiting = vi.fn();
  const patience = createStartPatience(waiting, 1_300);
  let first = true;
  await patience.step("the audit log", () => {
    if (!first) return Promise.resolve();
    first = false;
    return late();
  });
  // A step that waits by itself gets what is left, and its wait counts too.
  await patience.within((leftMs) => {
    expect(leftMs).toBeLessThan(900);
    return Promise.resolve();
  });

  await expect(patience.step("alerts", late)).rejects.toThrow(
    "Query read timeout",
  );
  await expect(patience.step("apps", late)).rejects.toThrow(
    "Query read timeout",
  );
  expect(waiting.mock.calls.map(([step]) => step as string)).toEqual([
    "the audit log",
    "alerts",
  ]);
});

it("finds a late database inside the errors that wrap it", () => {
  const inner = Object.assign(new Error("starting up"), { code: "57P03" });
  const wrapped = new DrizzleQueryError("select 1", [], inner);
  expect(isLate(new Error("no keys", { cause: wrapped }))).toBe(true);
  expect(isLate(new Error("no keys"))).toBe(false);
  expect(isLate("Query read timeout")).toBe(false);
  // A pooler's refusal of a login, in the class of lost connections.
  const refused = Object.assign(new Error("no such user"), { code: "08P01" });
  expect(isLate(refused)).toBe(false);
});
