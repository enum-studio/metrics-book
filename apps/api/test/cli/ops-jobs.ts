import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  approveLogin,
  rollbackProbe,
  opsTestQuery,
  opsWriteHeaders,
  opsWriteState,
  startCliStack,
  type CliIdentity,
  type CliRun,
  type CliStack,
} from "./cli-stack.js";
import { opsRequest } from "../../src/ops/components.js";
import { lock } from "../database.js";

/*
 * What the cli-ops security files share. They were one file, cli-ops-jobs,
 * until it took nine minutes; the tests moved unchanged.
 */

/**
 * cli-ops-jobs runs jobs, and the postgres recovery cases, on the fixed
 * warehouse, warehouse_benchmark, restore_sandbox and metrics_book backup
 * databases. It holds those while every other file runs beside it.
 */
export function holdFixedDatabases() {
  let release: (() => void) | undefined;
  beforeAll(async () => {
    release = await lock("ops-fixed-databases");
  }, 600_000);
  afterAll(() => {
    release?.();
  });
}

export const EXPECTED_RUN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

export async function enqueueAs(
  stack: CliStack,
  identity: CliIdentity,
  job = "rollback",
  expectedRun = EXPECTED_RUN,
) {
  return fetch(`${stack.baseUrl}/api/v1/ops/jobs/${job}`, {
    method: "POST",
    headers: {
      ...(await opsWriteHeaders(stack, identity)),
      "content-type": "application/json",
    },
    body: JSON.stringify({ expected_run_id: expectedRun }),
  });
}

export function locallyRefused(reply: CliRun) {
  expect(reply.exitCode).toBe(1);
  expect(reply.document).toMatchObject({
    refusals: [{ code: "access.person_required" }],
  });
  for (const field of [
    "http_status",
    "http_request_id",
    "post_started_at",
    "job_request_id",
  ])
    expect(reply.document).not.toHaveProperty(field);
}

export function accepted(reply: CliRun) {
  expect(reply.exitCode, reply.stdout).toBe(0);
  expect(reply.document).toMatchObject({ ok: true });
  return opsRequest.parse(reply.document?.data);
}

export function refusal(
  reply: CliRun,
  status: number,
  code: string,
  apiError: string,
) {
  expect(reply.exitCode).toBe(1);
  expect(reply.document).toMatchObject({
    http_status: status,
    api_error: apiError,
    refusals: [{ code }],
  });
  expect(reply.document).not.toHaveProperty("data");
  return z
    .object({
      http_request_id: z.string(),
      origin: z.string(),
      refusals: z.array(z.object({ suggestion: z.string().min(1) })).length(1),
    })
    .parse(reply.document);
}

export const RECOVERY_STATES = [
  "rollback",
  "publish",
  "null_stamp",
  "stamp_ahead",
] as const;

/** The recovery cases for one warehouse: the explicit expectation, then each unrecorded state. */
export function recoveryTests(
  warehouse: "duckdb" | "postgres",
  explicit: boolean,
  states: readonly (typeof RECOVERY_STATES)[number][],
) {
  let stack: CliStack;
  beforeAll(async () => {
    stack = await startCliStack({ ops: true, opsWarehouse: warehouse });
  }, 240_000);
  beforeEach(async () => {
    await opsTestQuery(
      stack,
      "drop trigger if exists refuse_rollback_result on run_step",
    );
    await opsTestQuery(
      stack,
      "drop function if exists refuse_rollback_result()",
    );
    await opsTestQuery(stack, "delete from job_request");
    await opsTestQuery(stack, "delete from run");
  });
  afterAll(async () => {
    await stack.close();
  });
  if (explicit)
    it(`explicit rollback expectation survives lost replies and recovery on ${warehouse}`, async () => {
      try {
        await stack.prepareOpsJobs(true);
        const person = await stack.opsIdentity(["admin"], "person");
        const headers = await opsWriteHeaders(stack, person);
        const read = async () =>
          z.object({ run_id: z.uuid() }).parse(
            await (
              await fetch(`${stack.baseUrl}/api/v1/ops/rollback/current`, {
                headers,
              })
            ).json(),
          ).run_id;
        const expected = await read();
        const noFlag = await stack.run(
          ["ops", "rollback", "--wait", "0", "--json"],
          person,
        );
        expect(noFlag.exitCode).toBe(1);
        expect(noFlag.document).toMatchObject({
          refusals: [
            {
              code: "ops.expected_run_required",
              value: expected,
              suggestion: `mb ops rollback --expect ${expected} --url ${stack.baseUrl} --json`,
            },
          ],
        });
        expect((await opsWriteState(person)) !== null).toBe(true);
        expect(await stack.opsQueueCount()).toBe(0);
        const argv = [
          "ops",
          "rollback",
          "--expect",
          expected,
          "--wait",
          "0",
          "--json",
        ];
        rollbackProbe.dropReply = true;
        const lost = await stack.run(argv, person);
        expect(lost.document).toMatchObject({
          refusals: [{ code: "ops.write_uncertain" }],
        });
        await stack.runOpsWorkerOnce();
        expect(await stack.opsSentinel()).toEqual(["1", "1"]);
        expect((await stack.run(argv, person)).exitCode).toBe(1);
        expect(await stack.opsQueueCount()).toBe(1);
        expect(
          (
            await approveLogin(
              stack,
              "admin",
              ["login", "--scopes", "ops:write", "--json"],
              person,
            )
          ).exitCode,
        ).toBe(0);
        const again = accepted(await stack.run(argv, person));
        await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
          "rollback_run_changed",
        );
        const shown = await stack.run(
          ["ops", "request", again.request_id, "--json"],
          person,
        );
        expect(shown.exitCode).toBe(1);
        expect(shown.document).toMatchObject({
          data: { result: { checks: [{ code: "rollback_run_changed" }] } },
        });
        expect(await stack.opsSentinel()).toEqual(["1", "1"]);
        expect(
          (
            await approveLogin(
              stack,
              "admin",
              ["login", "--scopes", "ops:write", "--json"],
              person,
            )
          ).exitCode,
        ).toBe(0);
        accepted(
          await stack.run(
            [
              "ops",
              "rollback",
              "--expect",
              await read(),
              "--wait",
              "0",
              "--json",
            ],
            person,
          ),
        );
        await stack.runOpsWorkerOnce();
        expect(await stack.opsSentinel()).toEqual(["0", "0"]);
      } finally {
        rollbackProbe.dropReply = false;
      }
    }, 240_000);

  for (const state of states) {
    it(`CLI recovers an unrecorded ${state} on ${warehouse}`, async () => {
      try {
        await stack.prepareOpsJobs(true);
        const person = await stack.opsIdentity(["admin"], "person");
        const headers = await opsWriteHeaders(stack, person);
        const read = async () =>
          z.object({ run_id: z.uuid().nullable() }).parse(
            await (
              await fetch(`${stack.baseUrl}/api/v1/ops/rollback/current`, {
                headers,
              })
            ).json(),
          ).run_id;
        const approve = async () => {
          expect(
            (
              await approveLogin(
                stack,
                "admin",
                ["login", "--scopes", "ops:write", "--json"],
                person,
              )
            ).exitCode,
          ).toBe(0);
        };
        const submit = async (expected: string) =>
          accepted(
            await stack.run(
              [
                "ops",
                "rollback",
                "--expect",
                expected,
                "--wait",
                "0",
                "--json",
              ],
              person,
            ),
          );
        const inspect = async (id: string) =>
          stack.run(["ops", "request", id, "--json"], person);
        const refused = async (
          expected: string,
          actual: string,
          sentinel: string[],
        ) => {
          const made = await submit(expected);
          await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
            "rollback_run_changed",
          );
          const shown = await inspect(made.request_id);
          expect(shown.exitCode).toBe(1);
          expect(shown.document).toMatchObject({
            data: {
              status: "failed",
              result: {
                checks: [
                  {
                    code: "rollback_run_changed",
                    value: actual,
                    passed: false,
                  },
                ],
              },
            },
          });
          expect(await stack.opsSentinel()).toEqual(sentinel);
        };
        const expected = z.uuid().parse(await read());
        if (state === "rollback") {
          await opsTestQuery(
            stack,
            "create function refuse_rollback_result() returns trigger language plpgsql as $$ begin if new.kind='rollback' then raise exception 'synthetic lost record'; end if; return new; end $$",
          );
          await opsTestQuery(
            stack,
            "create trigger refuse_rollback_result before insert on run_step for each row execute function refuse_rollback_result()",
          );
          const uncertain = await submit(expected);
          await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
            "rollback_switch_uncertain",
          );
          const warning = await inspect(uncertain.request_id);
          const suggestion: unknown = expect.stringContaining("--expect");
          expect(warning.document).toMatchObject({
            refusals: [{ suggestion }],
          });
          await opsTestQuery(
            stack,
            "drop trigger refuse_rollback_result on run_step",
          );
          await opsTestQuery(stack, "drop function refuse_rollback_result()");
          expect(await read()).toBe(expected);
          await approve();
          const intent = await opsTestQuery(
            stack,
            "select detail->>'target' as target from run_step where name='rollback_target' order by id desc limit 1",
          );
          const target = z
            .array(z.object({ target: z.uuid() }))
            .parse(intent.rows)[0];
          if (target === undefined)
            throw new Error("Missing saved rollback intent");
          await refused(target.target, expected, ["1", "1"]);
          await approve();
        } else if (state === "publish") {
          const actual = expected;
          await opsTestQuery(
            stack,
            "delete from run_step where kind='publish' and run_id=$1",
            [actual],
          );
          const stale = z.uuid().parse(await read());
          expect(stale).not.toBe(actual);
          await refused(stale, actual, ["2", "2"]);
          await approve();
        } else if (state === "null_stamp") {
          await opsTestQuery(
            stack,
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values ($1,'rollback','rollback',clock_timestamp(),0,'passed','{}')",
            [expected],
          );
          expect(
            (
              await fetch(`${stack.baseUrl}/api/v1/ops/rollback/current`, {
                headers,
              })
            ).status,
          ).toBe(503);
          const missing = await stack.run(
            ["ops", "rollback", "--json"],
            person,
          );
          expect(missing.exitCode).toBe(1);
          expect(missing.document).toMatchObject({
            http_status: 503,
            refusals: [{ code: "remote.unavailable" }],
          });
          expect((await opsWriteState(person)) !== null).toBe(true);
          await refused("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", expected, [
            "2",
            "2",
          ]);
          await approve();
        } else {
          const ahead = expected;
          const moved = await submit(ahead);
          await stack.runOpsWorkerOnce();
          const shown = accepted(await inspect(moved.request_id));
          const actual = z.uuid().parse(await read());
          await opsTestQuery(
            stack,
            "delete from run_step where run_id=$1 and (kind='rollback' or name='rollback_target')",
            [shown.run_id],
          );
          expect(await read()).toBe(ahead);
          await approve();
          await refused(ahead, actual, ["1", "1"]);
          return;
        }
        const made = await submit(expected);
        await stack.runOpsWorkerOnce();
        const shown = accepted(await inspect(made.request_id));
        expect(shown.status).toBe("passed");
        expect(await stack.opsSentinel()).toEqual(["1", "1"]);
        const current = z.uuid().parse(await read());
        expect(current).not.toBe(expected);
        await approve();
        await refused(expected, current, ["1", "1"]);
        await approve();
        const deliberate = await submit(current);
        await stack.runOpsWorkerOnce();
        expect(accepted(await inspect(deliberate.request_id)).status).toBe(
          "passed",
        );
        expect(await stack.opsSentinel()).toEqual(["0", "0"]);
      } finally {
        rollbackProbe.dropReply = false;
      }
    }, 240_000);
  }
}
