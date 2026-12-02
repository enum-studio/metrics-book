import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { generateOpenApiDocument } from "../../scripts/openapi.js";
import {
  apiKeys,
  body,
  build,
  declaration,
  from,
  migrator,
  signIn,
} from "../../test/service-account.js";

it("real audit replies validate against read_audit", async () => {
  const document = await generateOpenApiDocument();
  const id = "https://openapi.invalid/audit.json";
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema({ ...document, $id: id });
  const validate = (status: number) =>
    ajv.compile({
      $ref: `${id}#/paths/~1api~1v1~1admin~1audit/get/responses/${String(status)}/content/application~1json/schema`,
    });
  const declared = declaration({
    roles: ["admin"],
    credential_kinds: ["api_key"],
  });
  const built = build([declared]);
  await built.sync();
  const cookie = await signIn(built, ["admin"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Synthetic session missing");
  try {
    const request = () =>
      from(
        built.app,
        `/api/v1/admin/audit?principal=${encodeURIComponent(session.user.id)}&status=ok&limit=1`,
        { headers: { cookie } },
      );
    await request();
    await migrator.query(
      "update audit_event set bytes = $1, rows = $2, metrics = $3 where principal_id = $4",
      ["9007199254740993", 1, ["sales.total"], session.user.id],
    );
    const response = await request();
    expect(response.status).toBe(200);
    const page = await body(response);
    const accepts = validate(200);
    expect(accepts(page)).toBe(true);
    expect(accepts({ ...page, extra: true })).toBe(false);
    expect(accepts({ events: [], next_cursor: 1 })).toBe(false);
    const events = page.events;
    if (!Array.isArray(events) || !events[0])
      throw new Error("Audit row missing");
    const firstEvent = z.record(z.string(), z.unknown()).parse(events[0]);
    expect(firstEvent.bytes).toBe("9007199254740993");
    for (const via of ["alert_check", "alert_test"])
      expect(accepts({ ...page, events: [{ ...firstEvent, via }] })).toBe(true);
    for (const field of Object.keys(firstEvent)) {
      const event = Object.fromEntries(
        Object.entries(firstEvent).filter(([key]) => key !== field),
      );
      expect(accepts({ ...page, events: [event] })).toBe(false);
    }
    expect(accepts({ ...page, events: [{ ...firstEvent, bytes: 1 }] })).toBe(
      false,
    );
    const made = await body(
      await apiKeys(built, cookie, declared.name, "POST", {}),
    );
    if (typeof made.key !== "string") throw new Error("Synthetic key missing");
    const denied = await from(built.app, "/api/v1/admin/audit", {
      headers: { authorization: `Bearer ${made.key}` },
    });
    expect(denied.status).toBe(403);
    const refusal = await body(denied);
    expect(validate(403)(refusal)).toBe(true);
    expect(refusal.error).toBe("forbidden");
    expect(validate(403)({ ...refusal, error: 1 })).toBe(false);
    const parameters = document.paths["/api/v1/admin/audit"]?.get?.parameters;
    expect(parameters?.map((p) => ("$ref" in p ? p.$ref : p.name))).toEqual([
      "principal",
      "decision",
      "dataset",
      "status",
      "via",
      "from",
      "to",
      "cursor",
      "limit",
    ]);
    expect(parameters?.at(-1)).toMatchObject({
      name: "limit",
      schema: { type: "integer", default: 50, minimum: 1, maximum: 200 },
    });
  } finally {
    await migrator.query("delete from audit_event where principal_id = $1", [
      session.user.id,
    ]);
  }
});
