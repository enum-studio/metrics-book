import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  expireApprovingSession,
  credentialState,
  opsWriteHeaders,
  startCliStack,
  withAuditBlocked,
  type CliRun,
} from "../../test/cli/cli-stack.js";

const page = z.object({
  events: z.array(z.record(z.string(), z.unknown())),
  next_cursor: z.string().nullable(),
});
function data(reply: CliRun) {
  expect(reply.exitCode).toBe(0);
  expect(reply.document).toMatchObject({ ok: true, command: "ops audit" });
  return page.parse(reply.document?.data);
}

it("ops reader cannot read audit but admin person can", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const admin = await stack.deviceIdentity("admin");
    const viewer = await stack.deviceIdentity("viewer");
    const reader = await stack.opsIdentity(["ops_reader"], "person");
    const keys = [
      await stack.apiKey("viewer"),
      await stack.apiKey("admin"),
      await stack.opsIdentity(["ops_reader"], "service_account"),
    ];
    const args = ["ops", "audit", "--json"];
    for (const identity of [viewer, reader, ...keys]) {
      const before = (await stack.auditRows()).length;
      const denied = await stack.run(
        [...args, "--from", "malformed"],
        identity,
      );
      expect(denied.exitCode).toBe(2);
      expect(denied.document).toMatchObject({
        refusals: [{ code: "usage", field: "from" }],
      });
      const reply = await stack.run(args, identity);
      expect(reply.exitCode).toBe(1);
      expect(reply.document).toMatchObject({
        ok: false,
        http_status: 403,
        api_error: "forbidden",
        refusals: [{ code: "remote.forbidden" }],
      });
      expect(reply.document).not.toHaveProperty("data");
      expect(reply.document).toMatchObject({
        refusals: [{ field: "permission", value: "read_audit" }],
      });
      expect((await stack.auditRows()).slice(before)).toEqual([
        expect.objectContaining({
          action: "read_audit",
          resource_kind: "admin",
          decision: "deny",
          status: "forbidden",
        }),
      ]);
    }
    const before = (await stack.auditRows()).length;
    const first = data(await stack.run([...args, "--limit", "1"], admin));
    expect(first.events).toHaveLength(1);
    expect(first.next_cursor).toBeTypeOf("string");
    const own = (await stack.auditRows()).slice(before);
    expect(
      own.map((row) => [
        row.action,
        row.resource_kind,
        row.decision,
        row.status,
      ]),
    ).toEqual([
      ["read_audit", "admin", "allow", "decided"],
      ["read_audit", "admin", "allow", "ok"],
    ]);
    const next = data(
      await stack.run(
        [...args, "--limit", "1", "--cursor", String(first.next_cursor)],
        admin,
      ),
    );
    expect(next.events).toHaveLength(1);
    expect(next.events[0]?.id).not.toBe(first.events[0]?.id);
    const filtered = data(
      await stack.run(
        [
          ...args,
          "--principal",
          String(own[0]?.principal_id),
          "--decision",
          "allow",
          "--status",
          "ok",
          "--from",
          "2000-01-01T00:00Z",
          "--to",
          "2100-01-01T00:00:00+00:00",
        ],
        admin,
      ),
    );
    expect(filtered.events.length).toBeGreaterThan(0);
    expect(
      filtered.events.every(
        (row) =>
          row.principal_id === own[0]?.principal_id &&
          row.decision === "allow" &&
          row.status === "ok",
      ),
    ).toBe(true);
    expect(
      data(await stack.run([...args, "--dataset", "missing_dataset"], admin))
        .events,
    ).toEqual([]);
    const blocked = await withAuditBlocked(stack, () => stack.run(args, admin));
    expect(blocked.exitCode).toBe(1);
    expect(blocked.document).toMatchObject({
      http_status: 503,
      refusals: [{ code: "remote.unavailable" }],
    });
    expect(blocked.document).not.toHaveProperty("data");
    const conflicting = await stack.run(
      [...args, "--url", "https://other.example.invalid"],
      keys[0],
    );
    expect(conflicting.exitCode).toBe(1);
    expect(conflicting.document).toMatchObject({
      refusals: [{ code: "auth.config" }],
    });
    const writer = await stack.opsIdentity(["admin"], "person");
    const stored = z
      .object({
        logins: z.record(z.string(), z.object({ access_token: z.string() })),
      })
      .parse(await credentialState(writer));
    const token = stored.logins[stack.baseUrl]?.access_token;
    if (!token) throw new Error("Synthetic login missing");
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const replies: { operation: string; status: number; data: unknown }[] = [];
    const read = async (
      operation: string,
      path: string,
      init: RequestInit = {},
    ) => {
      const response = await fetch(`${stack.baseUrl}/api/v1/${path}`, {
        ...init,
        headers:
          init.method === "POST"
            ? { ...headers, ...(await opsWriteHeaders(stack, writer)) }
            : headers,
      });
      const data: unknown = await response.json();
      replies.push({ operation, status: response.status, data });
      return { status: response.status, data };
    };
    const evidence = await stack.seedOpsEvidence();
    for (const [operation, path] of [
      ["ops_top", "top"],
      ["ops_run", `runs/${evidence.run_id}`],
      ["ops_queries", "queries"],
      ["ops_diff", `diff/${evidence.git_sha}`],
      ["ops_doctor", "doctor"],
      ["ops_whoami", "whoami"],
      ["ops_check", "check"],
    ] as const)
      expect((await read(operation, `ops/${path}`)).status).toBe(200);
    const queued = await read("ops_enqueue_job", "ops/jobs/ops_disk", {
      method: "POST",
      body: "{}",
    });
    expect(queued.status).toBe(202);
    const request = z.object({ request_id: z.string() }).parse(queued.data);
    await stack.runOpsWorkerOnce();
    expect(
      (await read("ops_request", `ops/requests/${request.request_id}`)).status,
    ).toBe(200);
    expect(
      (await read("ops_disk_report", `ops/disk/${request.request_id}`)).status,
    ).toBe(200);
    expect((await read("read_audit", "admin/audit?limit=1")).status).toBe(200);
    const validated = execFileSync(
      "uv",
      [
        "run",
        "python",
        "-c",
        `
import json, sys
from metrics_book.remote.contracts import validate_response
replies = json.load(sys.stdin)
for reply in replies:
    validate_response(reply["operation"], reply["status"], reply["data"])
print(len(replies))
`,
      ],
      {
        cwd: new URL("../../../../", import.meta.url),
        input: JSON.stringify(replies),
        encoding: "utf8",
      },
    );
    expect(validated.trim()).toBe("11");
    await expireApprovingSession(stack, admin);
    const revoked = await stack.run(args, admin);
    expect(revoked.exitCode).toBe(1);
    expect(revoked.document).toMatchObject({
      refusals: [{ code: "remote.unauthenticated" }],
    });
  } finally {
    await stack.close();
  }
});
