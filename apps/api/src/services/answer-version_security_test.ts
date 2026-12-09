import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { answerVersion } from "./answer-version.js";
import type { Queryable } from "./freshness.js";

const RUN_1 = "6f1c2d3e-0000-4000-8000-000000000001";
const RUN_2 = "6f1c2d3e-0000-4000-8000-000000000002";

const reader: Principal = {
  kind: "person",
  id: "person-ada",
  roles: ["viewer", "finance"],
  attributes: { country: ["DK", "SE"] },
  via: "browser",
  client_id: null,
};

/**
 * A database whose served run and newest passed catalog sync are these. A
 * null run is a rollback that names none: its row still has a time.
 */
function database(run: string | null, sync: string | null): Queryable {
  return {
    query: (text: string) =>
      Promise.resolve({
        rows: text.includes("catalog_sync")
          ? sync === null
            ? []
            : [{ git_sha: sync, at: new Date("2026-12-09T10:00:00Z") }]
          : [{ run_id: run, at: new Date("2026-12-09T09:00:00Z") }],
      }),
  } as unknown as Queryable;
}

it("names no run, sync, role or value, and holds while nothing changes", async () => {
  const version = await answerVersion(database(RUN_1, "abc1234"), reader);
  expect(version).toMatch(/^[0-9a-f]{32}$/);
  for (const secret of [
    RUN_1,
    "6f1c2d3e",
    "abc1234",
    "finance",
    "DK",
    "person-ada",
  ])
    expect(version).not.toContain(secret);
  // Role and value order do not change it.
  expect(
    await answerVersion(database(RUN_1, "abc1234"), {
      ...reader,
      roles: ["finance", "viewer"],
      attributes: { country: ["SE", "DK"] },
    }),
  ).toBe(version);
});

it("changes with a publish, a catalog sync and the reader's own access", async () => {
  const before = await answerVersion(database(RUN_1, "abc1234"), reader);
  const changes: [Queryable, Principal][] = [
    [database(RUN_2, "abc1234"), reader],
    [database(null, "abc1234"), reader],
    [database(RUN_1, "def5678"), reader],
    [database(RUN_1, "abc1234"), { ...reader, roles: ["viewer"] }],
    [
      database(RUN_1, "abc1234"),
      { ...reader, attributes: { country: ["DK"] } },
    ],
    [database(RUN_1, "abc1234"), { ...reader, id: "person-bo" }],
  ];
  for (const [db, principal] of changes)
    expect(await answerVersion(db, principal)).not.toBe(before);
});

it("answers unavailable when the database cannot say", async () => {
  const broken = {
    query: () => Promise.reject(new Error("connection refused")),
  } as unknown as Queryable;
  await expect(answerVersion(broken, reader)).rejects.toMatchObject({
    status: 503,
  });
});

it("still answers while a rollback names no run", async () => {
  const version = await answerVersion(database(null, "abc1234"), reader);
  expect(version).toMatch(/^[0-9a-f]{32}$/);
});
