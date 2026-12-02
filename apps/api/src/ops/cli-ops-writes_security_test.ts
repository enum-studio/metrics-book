import { expect, it } from "vitest";
import { decodeJwt } from "jose";
import { z } from "zod";
import {
  approveLogin,
  rollbackProbe,
  holdOpsFailure,
  opsTestQuery,
  withOpsJobReadsHeld,
  exhaustOpsAllowance,
  opsWriteHeaders,
  withApiKeyPoolHeld,
  withOpsTableLocked,
  credentialState,
  opsWriteState,
  expireOpsWrite,
  expireLocal,
  lastPythonHome,
  startCliStack,
  type CliIdentity,
} from "../../test/cli/cli-stack.js";
import {
  accepted,
  enqueueAs,
  EXPECTED_RUN,
  locallyRefused,
  refusal,
} from "../../test/cli/ops-jobs.js";

it("ops:write requires an explicit fresh device approval", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const missing = await stack.run([
      "login",
      "--scopes",
      "ops:write",
      "--json",
    ]);
    expect(missing.exitCode).toBe(1);
    expect(missing.document).toMatchObject({
      refusals: [{ code: "auth.missing" }],
    });
    const ordinary = await approveLogin(stack, "admin", ["login", "--json"]);
    expect(ordinary.exitCode).toBe(0);
    expect(
      z
        .object({ data: z.object({ scope: z.string() }) })
        .parse(ordinary.document)
        .data.scope.split(" "),
    ).not.toContain("ops:write");
    const identity: CliIdentity = {
      home: lastPythonHome(stack),
      environment: {},
      account: null,
    };
    const before = JSON.stringify(await credentialState(identity));
    const login = await approveLogin(
      stack,
      "admin",
      ["login", "--scopes", "ops:write", "--json"],
      identity,
    );
    expect(login.exitCode).toBe(0);
    expect(JSON.stringify(await credentialState(identity)) === before).toBe(
      true,
    );
    const write = z
      .record(
        z.string(),
        z
          .object({
            access_token: z.string(),
            expires_at: z.number(),
            scope: z.string(),
          })
          .strict(),
      )
      .parse(await opsWriteState(identity));
    expect(write[stack.baseUrl]?.scope).toBe("metrics:read ops:write");
    expect(
      Number(write[stack.baseUrl]?.expires_at) - Math.floor(Date.now() / 1000),
    ).toBeLessThanOrEqual(3600);
    for (let count = 0; count < 2; count++) {
      accepted(
        await stack.run(["ops", "disk", "--wait", "0", "--json"], identity),
      );
      await stack.runOpsWorkerOnce();
      expect((await opsWriteState(identity)) !== null).toBe(true);
    }
    await expireOpsWrite(stack, identity);
    const expired = await stack.run(
      ["ops", "disk", "--wait", "0", "--json"],
      identity,
    );
    expect(expired.exitCode).toBe(1);
    expect(expired.document).toMatchObject({ api_error: "ops_scope_required" });
    await expireLocal(stack, identity);
    const read = await stack.run(["ops", "top", "--json"], identity);
    expect(read.exitCode).toBe(0);
    expect(await credentialState(identity)).toHaveProperty("logins");
    const loggedOut = await stack.run(["logout", "--json"], identity);
    expect(loggedOut.exitCode).toBe(0);
    expect((await opsWriteState(identity)) === null).toBe(true);
    expect((await credentialState(identity)).active_origin).toBeNull();
  } finally {
    await stack.close();
  }
}, 60_000);

it.each(["body", "query"])(
  "invalid rollback %s consumes quota without disabling the permitted CLI emergency rollback",
  async (field) => {
    const stack = await startCliStack({ ops: true });
    try {
      const person = await stack.opsIdentity(["admin"], "person");
      await exhaustOpsAllowance(stack, person, 119);
      const invalid = async () =>
        fetch(
          `${stack.baseUrl}/api/v1/ops/jobs/rollback${field === "query" ? "?unexpected=true" : ""}`,
          {
            method: "POST",
            headers: {
              ...(await opsWriteHeaders(stack, person)),
              "content-type": "application/json",
            },
            body: JSON.stringify({
              expected_run_id: EXPECTED_RUN,
              ...(field === "body" ? { unexpected: true } : {}),
            }),
          },
        );
      expect((await invalid()).status).toBe(400);
      expect((await invalid()).status).toBe(429);
      expect(await stack.opsQueueCount()).toBe(0);
      const limited = refusal(
        await stack.run(["ops", "disk", "--wait", "0", "--json"], person),
        429,
        "remote.rate_limited",
        "rate_limited",
      );
      expect(limited.refusals[0]?.suggestion).toMatch(
        /Retry after \d+ seconds/,
      );
      expect((await opsWriteState(person)) !== null).toBe(true);
      const queued = accepted(
        await stack.run(
          [
            "ops",
            "rollback",
            "--expect",
            EXPECTED_RUN,
            "--wait",
            "0",
            "--json",
          ],
          person,
        ),
      );
      expect(queued.status).toBe("queued");
      expect((await opsWriteState(person)) === null).toBe(true);
      expect(await stack.opsQueueCount()).toBe(1);
    } finally {
      await stack.close();
    }
  },
);

it("CLI busy rollback consumes quota and restores the grant on both definite refusals", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const person = await stack.opsIdentity(["admin"], "person");
    const queued = accepted(
      await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
    );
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
    await exhaustOpsAllowance(stack, person, 119);
    const busy = refusal(
      await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
      409,
      "remote.refused",
      "ops_busy",
    );
    expect(busy.refusals[0]?.suggestion).toContain(
      `mb ops request ${queued.request_id} --watch --json --url ${stack.baseUrl}`,
    );
    expect((await opsWriteState(person)) !== null).toBe(true);
    expect(
      (await stack.auditRows())
        .filter((row) => row.request_id === busy.http_request_id)
        .map((row) => row.status),
    ).toEqual(["decided", "ops_busy"]);
    const limited = refusal(
      await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
      429,
      "remote.rate_limited",
      "rate_limited",
    );
    expect(limited.refusals[0]?.suggestion).toMatch(/Retry after \d+ seconds/);
    expect((await opsWriteState(person)) !== null).toBe(true);
    expect(await stack.opsQueueCount()).toBe(1);
  } finally {
    await stack.close();
  }
});

it("CLI scope refusal records deny only and its origin-bound approval suggestion works", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const person = await stack.deviceIdentity("admin");
    const denied = refusal(
      await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
      403,
      "remote.forbidden",
      "ops_scope_required",
    );
    expect(denied.refusals[0]?.suggestion).toContain(
      `mb login --scopes ops:write --url ${stack.baseUrl}`,
    );
    expect(
      (await stack.auditRows())
        .filter((row) => row.request_id === denied.http_request_id)
        .map((row) => ({ decision: row.decision, status: row.status })),
    ).toEqual([{ decision: "deny", status: "ops_scope_required" }]);
    expect(await stack.opsQueueCount()).toBe(0);
    expect((await opsWriteState(person)) === null).toBe(true);
    expect(
      (
        await approveLogin(
          stack,
          "admin",
          ["login", "--scopes", "ops:write", "--url", stack.baseUrl, "--json"],
          person,
        )
      ).exitCode,
    ).toBe(0);
    accepted(
      await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
    );
    expect((await opsWriteState(person)) === null).toBe(true);
    expect(await stack.opsQueueCount()).toBe(1);
  } finally {
    await stack.close();
  }
});

it("refuses CLI API-key writes locally and preserves server 503 and 403", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const account = await stack.apiKey("admin");
    const reply = await withApiKeyPoolHeld(stack, async () => {
      const server = await fetch(
        `${stack.baseUrl}/api/v1/ops/rollback/current`,
        { headers: await opsWriteHeaders(stack, account) },
      );
      expect(server.status).toBe(503);
      expect(await server.json()).toMatchObject({ error: "unavailable" });
      return stack.run(["ops", "rollback", "--wait", "0", "--json"], account);
    });
    const unavailable = refusal(
      reply,
      503,
      "remote.unavailable",
      "unavailable",
    );
    expect(unavailable.origin).toBe(stack.baseUrl);
    expect(unavailable.refusals[0]?.suggestion).toContain(
      `--url ${stack.baseUrl}`,
    );
    expect(reply.document).not.toHaveProperty("post_started_at");
    expect(reply.document).not.toHaveProperty("job_request_id");
    expect(await stack.opsQueueCount()).toBe(0);
    const denied = await stack.run(
      ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
      account,
    );
    locallyRefused(denied);
    expect(JSON.stringify(denied.document)).toContain(
      "Unset service credentials",
    );
    const server = await enqueueAs(stack, account);
    expect(server.status).toBe(403);
    expect(await server.json()).toMatchObject({ error: "forbidden" });
    expect(await stack.opsQueueCount()).toBe(0);
  } finally {
    await stack.close();
  }
});

it("CLI run-lock 503 preserves approval because the current run could not be read", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const person = await stack.opsIdentity(["admin"], "person");
    const reply = await withOpsTableLocked(stack, "run", () =>
      stack.run(["ops", "rollback", "--wait", "0", "--json"], person),
    );
    const unavailable = refusal(
      reply,
      503,
      "remote.unavailable",
      "unavailable",
    );
    expect(unavailable.refusals[0]?.suggestion).toContain(
      `--url ${stack.baseUrl}`,
    );
    expect(reply.document).not.toHaveProperty("post_started_at");
    expect((await opsWriteState(person)) !== null).toBe(true);
    expect(await stack.opsQueueCount()).toBe(0);
    accepted(
      await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
    );
    expect((await opsWriteState(person)) === null).toBe(true);
    expect(await stack.opsQueueCount()).toBe(1);
  } finally {
    await stack.close();
  }
});

it("rollback requires an expected run and failed current reads preserve approval", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const person = await stack.opsIdentity(["admin"], "person");
    const currentUrl = `${stack.baseUrl}/api/v1/ops/rollback/current`;
    expect((await fetch(currentUrl)).status).toBe(401);
    const viewer = await stack.opsIdentity(["viewer"], "person");
    const forbidden = await fetch(currentUrl, {
      headers: await opsWriteHeaders(stack, viewer),
    });
    expect(forbidden.status).toBe(403);
    const headers = await opsWriteHeaders(stack, person);
    expect((await fetch(currentUrl, { headers })).status).toBe(200);
    const missing = await fetch(`${stack.baseUrl}/api/v1/ops/jobs/rollback`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(missing.status).toBe(400);
    for (const expected_run_id of [
      null,
      "00000000-0000-0000-0000-000000000000",
    ]) {
      expect(
        (
          await fetch(`${stack.baseUrl}/api/v1/ops/jobs/rollback`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ expected_run_id }),
          })
        ).status,
      ).toBe(400);
    }
    expect(await stack.opsQueueCount()).toBe(0);
    const blocked = await withOpsTableLocked(stack, "run_step", () =>
      stack.run(["ops", "rollback", "--wait", "0", "--json"], person),
    );
    expect(blocked.exitCode).toBe(1);
    expect(blocked.document).toMatchObject({
      http_status: 503,
      api_error: "unavailable",
    });
    expect(blocked.document).not.toHaveProperty("post_started_at");
    expect((await opsWriteState(person)) !== null).toBe(true);
    expect(await stack.opsQueueCount()).toBe(0);
  } finally {
    await stack.close();
  }
});

it("POST failure after a good read stays uncertain, spends the grant and never suggests replay", async () => {
  const stack = await startCliStack({ ops: true });
  let release: (() => Promise<void>) | undefined;
  try {
    for (const failure of ["run", "audit", "api_key"] as const) {
      const person =
        failure === "api_key"
          ? await stack.apiKey("admin")
          : await stack.opsIdentity(["admin"], "person");
      const current = await fetch(
        `${stack.baseUrl}/api/v1/ops/rollback/current`,
        { headers: await opsWriteHeaders(stack, person) },
      );
      expect(current.status).toBe(200);
      if (failure === "api_key") {
        const before = (await stack.auditRows()).length;
        locallyRefused(
          await stack.run(
            [
              "ops",
              "rollback",
              "--expect",
              EXPECTED_RUN,
              "--wait",
              "0",
              "--json",
            ],
            person,
          ),
        );
        expect((await stack.auditRows()).length).toBe(before);
        release = await holdOpsFailure(stack, failure);
        const server = await enqueueAs(stack, person);
        expect(server.status).toBe(503);
        expect(await server.json()).toMatchObject({ error: "unavailable" });
        await release();
        release = undefined;
        expect(await stack.opsQueueCount()).toBe(0);
        continue;
      }
      rollbackProbe.beforePost = async () => {
        release = await holdOpsFailure(stack, failure);
      };
      const reply = await stack.run(
        [
          "ops",
          "rollback",
          "--expect",
          "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          "--wait",
          "0",
          "--json",
        ],
        person,
      );
      rollbackProbe.beforePost = undefined;
      await release?.();
      release = undefined;
      expect(reply.exitCode).toBe(1);
      expect(reply.document).toMatchObject({
        http_status: 503,
        refusals: [{ code: "ops.write_uncertain" }],
      });
      const [item] = z
        .array(z.object({ suggestion: z.string() }))
        .parse(reply.document?.refusals);
      expect(item?.suggestion).toContain(`--url ${stack.baseUrl}`);
      expect(item?.suggestion).toContain("--from ");
      expect(item?.suggestion).toContain("Do not submit again");
      expect(reply.document).toHaveProperty("post_started_at");
      expect(reply.document).not.toHaveProperty("job_request_id");
      expect((await opsWriteState(person)) === null).toBe(true);
      expect(await stack.opsQueueCount()).toBe(0);
    }
    const emergency = await stack.opsIdentity(["admin"], "person");
    const stored = z
      .object({
        logins: z.record(z.string(), z.object({ access_token: z.string() })),
      })
      .parse(await credentialState(emergency));
    const login = stored.logins[stack.baseUrl];
    if (!login) throw new Error("Fixture read login is missing");
    const { sub } = z
      .object({ sub: z.string() })
      .parse(decodeJwt(login.access_token));
    await opsTestQuery(
      stack,
      "insert into query_rate(principal_kind,principal_id,window_start,count,bucket) select 'person',$1,to_timestamp(floor(extract(epoch from now())/86400)*86400)+window_offset*interval '1 day',2000000000,'query' from unnest(array[0,1]) as window_offset on conflict (bucket,principal_kind,principal_id,window_start) do update set count=2000000000",
      [sub],
    );
    expect(
      (
        await fetch(`${stack.baseUrl}/api/v1/ops/rollback/current`, {
          headers: await opsWriteHeaders(stack, emergency),
        })
      ).status,
    ).toBe(429);
    accepted(
      await withOpsJobReadsHeld(stack, () =>
        stack.run(
          [
            "ops",
            "rollback",
            "--expect",
            EXPECTED_RUN,
            "--wait",
            "0",
            "--json",
          ],
          emergency,
        ),
      ),
    );
    expect((await opsWriteState(emergency)) === null).toBe(true);
    expect(await stack.opsQueueCount()).toBe(1);
  } finally {
    rollbackProbe.beforePost = undefined;
    await release?.();
    await stack.close();
  }
}, 180_000);
