import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  credentialState,
  accessWriteIdentity,
  startCliStack,
  type CliStack,
} from "./cli-stack.js";
import { roleUrl } from "../database.js";

/*
 * What the two cli-sa-api-keys security files share. They were one file
 * until it took nearly three minutes; the tests moved unchanged.
 */

export let stack: CliStack;
export const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
export const metadata = z.object({
  id: z.uuid(),
  account: z.string(),
  expires_at: z.string(),
  output_file: z.string(),
  environment_variable: z.literal("MB_API_KEY"),
});
/** Share the server while each case gets independent account declarations. */
export function stackPerFile() {
  let shared: CliStack;
  beforeAll(async () => {
    shared = stack = await startCliStack();
  }, 60_000);
  beforeEach(async () => {
    stack = shared;
    await stack.freshServiceAccounts();
  });
  afterEach(async () => {
    if (stack !== shared) await stack.close();
  });
  afterAll(async () => {
    await shared.close();
    await pool.end();
  });
}
/** Replaces this test's stack with one started with other options. */
export async function restartStack(
  options: Parameters<typeof startCliStack>[0],
) {
  stack = await startCliStack(options);
}
export async function audit(
  before: number,
  action: string,
  name: string,
  statuses: string[],
  decision = "allow",
  end?: number,
) {
  expect(
    (await stack.auditRows())
      .slice(before, end)
      .map((row) => [
        row.action,
        row.resource_kind,
        row.resource_id,
        row.decision,
        row.status,
      ]),
  ).toEqual(
    statuses.map((status) => [
      action,
      "admin",
      `service_account:${name}`,
      decision,
      status,
    ]),
  );
}
export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

export const RECOVERY_MODES = [
  "compensated",
  "revoke_loss",
  "create_loss",
  "gone_refusal",
  "hostile",
  "metadata_key",
  "encoded_metadata_key",
  "split_metadata_key",
  "invalid_key",
  "non_uuid",
  "empty_write_loss",
  "near_expiry",
  "reservation_swap",
  "format_key",
  "bad_expiry",
  "request_id",
  "safe_request_id",
  "format_key_revoked",
  "bad_expiry_revoked",
  "restrictive_umask",
];

/** The recovery table, for the modes one file runs. */
export function recoveryTests(modes: readonly string[]) {
  it.each(modes)(
    "recovers from %s without replay or secret output",
    async (mode) => {
      const account = await stack.apiKey("viewer");
      const name = z.string().parse(account.account);
      const admin = await accessWriteIdentity(
        stack,
        mode === "gone_refusal" ? "viewer" : "admin",
      );
      const path = join(admin.home, "token");
      const marker = join(admin.home, "near-expiry");
      const confirmed = [
        "compensated",
        "near_expiry",
        "reservation_swap",
        "format_key_revoked",
        "bad_expiry_revoked",
      ].includes(mode);
      const unknownId = mode === "create_loss" || mode === "non_uuid";
      const state = await credentialState(admin);
      const logins = z.record(z.string(), z.unknown()).parse(state.logins);
      const grants = z
        .record(z.string(), z.unknown())
        .parse(
          JSON.parse(
            await readFile(
              join(admin.home, ".config/mb/access-write.json"),
              "utf8",
            ),
          ),
        );
      const expiry = z
        .object({ expires_at: z.number() })
        .parse(grants[stack.baseUrl]).expires_at;
      if (
        [
          "compensated",
          "revoke_loss",
          "empty_write_loss",
          "near_expiry",
        ].includes(mode)
      ) {
        const clock =
          mode === "near_expiry"
            ? `real_time = time.time\ndef now():\n    return ${String(expiry - 5)} if os.path.exists(${JSON.stringify(marker)}) else real_time()\ntime.time = now\n`
            : "";
        await writeFile(
          join(admin.home, "sitecustomize.py"),
          `import resource, signal, time, os\nsignal.signal(signal.SIGXFSZ, signal.SIG_IGN)\nresource.setrlimit(resource.RLIMIT_FSIZE, (${mode === "empty_write_loss" ? "0, 0" : "8, 8"}))\n${clock}`,
          { mode: 0o600 },
        );
      }
      if (mode === "restrictive_umask")
        await writeFile(
          join(admin.home, "sitecustomize.py"),
          "import os\nos.umask(0o777)\n",
          { mode: 0o600 },
        );
      const requests: string[] = [];
      let key = "";
      let listenerFailed = false;
      const proxy = createServer((request, response) => {
        void (async () => {
          requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
          if (request.method === "DELETE" && !confirmed) {
            request.socket.destroy();
            return;
          }
          const upstream = await fetch(
            new URL(request.url ?? "/", stack.baseUrl),
            {
              method: request.method ?? "POST",
              headers: { authorization: request.headers.authorization ?? "" },
            },
          );
          let body = await upstream.text();
          if (request.method === "POST" && upstream.ok)
            key = z.object({ key: z.string() }).parse(JSON.parse(body)).key;
          if (mode === "gone_refusal") await unlink(path);
          if (request.method === "POST" && mode === "reservation_swap") {
            await unlink(path);
            await writeFile(path, "replacement", { mode: 0o600 });
          }
          if (mode === "near_expiry")
            await writeFile(marker, "1", { mode: 0o600 });
          if (
            request.method === "POST" &&
            (mode === "hostile" ||
              mode.endsWith("metadata_key") ||
              mode.startsWith("bad_expiry"))
          )
            body = JSON.stringify({
              ...z.record(z.string(), z.unknown()).parse(JSON.parse(body)),
              expires_at:
                mode === "hostile"
                  ? "\u001b[31mdate\u202e\\x"
                  : mode === "encoded_metadata_key"
                    ? Buffer.from(key).toString("base64")
                    : mode === "split_metadata_key"
                      ? key.slice(0, 12) + "\u202e" + key.slice(12)
                      : mode.startsWith("bad_expiry")
                        ? "2026-02-30T12:00:00Z"
                        : key,
            });
          if (
            request.method === "POST" &&
            (["invalid_key", "non_uuid"].includes(mode) ||
              mode.startsWith("format_key"))
          )
            body = JSON.stringify({
              ...z.record(z.string(), z.unknown()).parse(JSON.parse(body)),
              ...(mode === "non_uuid"
                ? { id: "not-a-uuid" }
                : {
                    key:
                      mode === "invalid_key"
                        ? "invalid-key-\ud800"
                        : "mb_sk_abc\nMB_URL=https://evil.example\u001b[2J",
                  }),
            });
          if (mode === "request_id")
            body = JSON.stringify({
              ...z.record(z.string(), z.unknown()).parse(JSON.parse(body)),
              key: key.toLowerCase(),
            });
          if (mode === "create_loss") {
            request.socket.destroy();
            return;
          }
          response.writeHead(upstream.status, {
            "content-type": "application/json",
            ...(mode === "request_id"
              ? { "x-request-id": key.toLowerCase() }
              : mode === "safe_request_id"
                ? { "x-request-id": "create-request-1" }
                : {}),
          });
          response.end(body);
        })().catch(() => {
          listenerFailed = true;
          response.destroy();
        });
      });
      await new Promise<void>((resolve) =>
        proxy.listen(0, "127.0.0.1", resolve),
      );
      const address = proxy.address();
      if (address === null || typeof address === "string")
        throw new Error("listener has no port");
      const origin = `http://127.0.0.1:${String(address.port)}`;
      await writeFile(
        join(admin.home, ".config/mb/credentials.json"),
        JSON.stringify({
          ...state,
          logins: { ...logins, [origin]: logins[stack.baseUrl] },
        }),
        { mode: 0o600 },
      );
      await writeFile(
        join(admin.home, ".config/mb/access-write.json"),
        JSON.stringify({ ...grants, [origin]: grants[stack.baseUrl] }),
        { mode: 0o600 },
      );
      const before = (await stack.auditRows()).length;
      try {
        const result = await stack.run(
          ["sa", "api-key", "create", name, "--output", path, "--json"],
          { ...admin, environment: { MB_URL: origin, PYTHONPATH: admin.home } },
        );
        if (key)
          expect(
            [
              key,
              key.toLowerCase(),
              Buffer.from(key).toString("base64"),
              key.slice(0, 12) + "\u202e" + key.slice(12),
            ].some((value) => (result.stdout + result.stderr).includes(value)),
          ).toBe(false);
        if (
          ["request_id", "safe_request_id", "restrictive_umask"].includes(mode)
        ) {
          expect(result.exitCode).toBe(0);
          if (mode === "safe_request_id")
            expect(result.document?.request_id).toBe("create-request-1");
          if (mode === "request_id")
            expect(result.document).not.toHaveProperty("request_id");
          expect((await stat(path)).mode & 0o777).toBe(0o600);
          expect(
            (await readFile(path, "utf8")) ===
              (mode === "request_id" ? key.toLowerCase() : key) + "\n",
          ).toBe(true);
          expect(requests.map((value) => value.split(" ")[0])).toEqual([
            "POST",
          ]);
          await audit(before, "create_service_account_api_key", name, [
            "decided",
            "ok",
          ]);
          return;
        }
        expect(result.exitCode).toBe(1);
        if (mode === "gone_refusal") {
          expect(result.document?.api_error).toBe("forbidden");
          await audit(
            before,
            "create_service_account_api_key",
            name,
            ["forbidden"],
            "deny",
          );
          expect(await exists(path)).toBe(false);
          return;
        }
        const rows = await pool.query<{ id: string; revoked_at: Date | null }>(
          "select id, revoked_at from service_account_api_key where account = $1 order by created_at",
          [name],
        );
        const created = rows.rows[1];
        if (created === undefined)
          throw new Error("create did not reach the real API");
        if (mode === "reservation_swap")
          expect((await readFile(path, "utf8")) === "replacement").toBe(true);
        else if (mode === "revoke_loss")
          expect((await stat(path)).size).toBe(8);
        else expect(await exists(path)).toBe(false);
        expect(created.revoked_at !== null).toBe(confirmed);
        const refusal = z
          .array(
            z.object({
              code: z.string(),
              field: z.string(),
              rule: z.string(),
              suggestion: z.string(),
            }),
          )
          .parse(result.document?.refusals)[0];
        if (refusal === undefined) throw new Error("refusal missing");
        expect(refusal.code).toBe(
          confirmed
            ? mode.endsWith("_revoked")
              ? "remote.protocol"
              : "auth.storage"
            : "auth.write_uncertain",
        );
        if (mode.endsWith("_revoked")) {
          expect(refusal.field).toBe("response");
          expect(refusal.rule).toContain("malformed");
          expect(refusal.rule).toContain("revocation was confirmed");
          expect(refusal.suggestion).toContain("deployment");
          expect(refusal.suggestion).not.toContain("writable");
        }
        expect(requests.map((value) => value.split(" ")[0])).toEqual(
          unknownId ? ["POST"] : ["POST", "DELETE"],
        );
        if (!confirmed) {
          expect(refusal.rule).toContain(
            unknownId
              ? "create outcome is uncertain"
              : "created, saving failed, and revocation is unconfirmed",
          );
          expect(refusal.suggestion).toContain(
            unknownId
              ? "mb connections list"
              : `mb sa api-key revoke ${name} --id ${created.id}`,
          );
          if (mode === "revoke_loss")
            expect(refusal.suggestion).toContain(path);
          else {
            expect(JSON.stringify(result.document).includes(path)).toBe(false);
            expect(refusal.suggestion).toContain("No key was saved locally.");
          }
        }
        await audit(
          before,
          "create_service_account_api_key",
          name,
          ["decided", "ok"],
          "allow",
          confirmed ? before + 2 : undefined,
        );
        if (confirmed)
          await audit(before + 2, "revoke_service_account_api_key", name, [
            "decided",
            "ok",
          ]);
        expect(result.document?.ok).toBe(false);
      } finally {
        await new Promise<void>((resolve, reject) =>
          proxy.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
        expect(listenerFailed).toBe(false);
      }
    },
    60_000,
  );
}
