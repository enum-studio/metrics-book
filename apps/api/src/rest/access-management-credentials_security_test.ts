import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  enrolled,
  from,
  pool,
  withApiKeys,
  BASE,
} from "../../test/service-account.js";
import { cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAccessManagement } from "../services/access-management.js";

for (const kind of ["api_key", "key_pair"] as const) {
  it(`refuses a real admin service-account ${kind} before target lookup`, async () => {
    const account =
      kind === "api_key"
        ? await withApiKeys({ roles: ["admin"] })
        : await enrolled({ roles: ["admin"] });
    const credential =
      "make" in account
        ? (await account.make()).key
        : z
            .object({ access_token: z.string() })
            .parse(await (await account.token()).json()).access_token;
    const app = createApp({
      pool,
      auth: account.built.auth,
      logger,
      gitSha: "test",
      apiKeys: apiKeyRuntime(pool),
      accessManagement: createAccessManagement({
        pool,
        authorizer: createAuthorizer(cerbosUrl()),
        baseUrl: new URL(BASE),
      }),
    });
    const send = (person_id: string) =>
      from(app, "/api/v1/admin/access/changes", {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          origin: BASE,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "suspend", person_id, reason: "test" }),
      });
    const hidden = await send("admin");
    const missing = await send(randomUUID());
    expect(hidden.status).toBe(403);
    expect(await hidden.json()).toEqual(await missing.json());
    expect(missing.status).toBe(403);
    const refused = await pool.query(
      "select principal_kind,actor_person_id,actor_session_id from audit_event where action='access_refusal' and principal_id=$1",
      [account.name],
    );
    expect(refused.rows).toEqual([
      {
        principal_kind: "service_account",
        actor_person_id: null,
        actor_session_id: null,
      },
      {
        principal_kind: "service_account",
        actor_person_id: null,
        actor_session_id: null,
      },
    ]);
    if ("token" in account) {
      const escalated = await account.token(undefined, {
        resource: `${BASE}/api/v1`,
        scope: "metrics:read access:write",
      });
      expect(escalated.status).toBe(400);
      expect(await escalated.json()).toMatchObject({ error: "invalid_scope" });
    }
  });
}
