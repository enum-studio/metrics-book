import { expect, it } from "vitest";
import { z } from "zod";
import {
  API,
  BASE,
  body,
  build,
  declaration,
  from,
  newKey,
  signIn,
  pool,
} from "../../test/service-account.js";

it("requires a write grant on all six credential routes and audits each refusal", async () => {
  const account = declaration({ credential_kinds: ["key_pair", "api_key"] });
  const built = build([account]);
  await built.sync();
  const cookie = await signIn(built, ["admin"]);
  async function grant(scope: string) {
    const form = (values: Record<string, string>) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(values).toString(),
    });
    const device = await body(
      await from(
        built.app,
        "/api/auth/device/code",
        form({
          client_id: "mb-cli",
          resource: API,
          scope,
        }),
      ),
    );
    const steps: Record<string, string>[] = [
      { user_code: z.string().parse(device.user_code) },
      { user_code: z.string().parse(device.user_code), decision: "approve" },
    ];
    for (const fields of steps) {
      const approved = await from(built.app, "/device", {
        ...form(fields),
        headers: { ...form(fields).headers, cookie, origin: BASE },
      });
      expect(approved.status).toBe(200);
    }
    const token = await body(
      await from(
        built.app,
        "/api/auth/oauth2/token",
        form({
          client_id: "mb-cli",
          resource: API,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: z.string().parse(device.device_code),
        }),
      ),
    );
    return { authorization: `Bearer ${z.string().parse(token.access_token)}` };
  }
  const read = await grant("metrics:read offline_access");
  const write = await grant("metrics:read access:write");
  const pair = await newKey();
  const root = `/api/v1/admin/service-accounts/${account.name}`;
  const send = (
    path: string,
    method: string,
    headers: Record<string, string>,
    payload?: unknown,
  ) =>
    from(built.app, path, {
      method,
      headers: { ...headers, origin: BASE, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  const created = await send(`${root}/api-keys`, "POST", { cookie }, {});
  expect(created.status).toBe(201);
  const id = z.string().parse((await body(created)).id);
  const listed = await send("/api/v1/admin/connections", "GET", write);
  expect(listed.status).toBe(200);
  const connections = z
    .object({ connections: z.array(z.object({ id: z.string() })) })
    .parse(await listed.json());
  const connection = connections.connections[0];
  if (!connection) throw new Error("device grant made no connection");
  for (const [method, path, payload, status] of [
    ["POST", `${root}/keys`, pair.jwk, 201],
    ["DELETE", `${root}/keys/${pair.kid}`, undefined, 200],
    ["POST", `${root}/api-keys`, {}, 201],
    ["DELETE", `${root}/api-keys/${id}`, undefined, 200],
    ["GET", "/api/v1/admin/connections", undefined, 200],
    ["DELETE", `/api/v1/admin/connections/${connection.id}`, undefined, 200],
  ] as const) {
    const denied = await send(path, method, read, payload);
    expect(denied.status, path).toBe(403);
    expect(await body(denied)).toMatchObject({
      error: "access.scope_required",
      suggestion: `mb login --scopes access:write --url ${BASE}`,
    });
    expect(
      (
        await pool.query(
          "select decision,status from audit_event where request_id=$1",
          [denied.headers.get("x-request-id")],
        )
      ).rows,
    ).toEqual([{ decision: "deny", status: "access.scope_required" }]);
    expect((await send(path, method, write, payload)).status, path).toBe(
      status,
    );
  }
});
