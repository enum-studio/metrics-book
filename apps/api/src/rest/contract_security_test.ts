import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { brandJson } from "../../test/brand.js";
import { CLI_CLIENT_ID } from "../auth/oauth.js";
import {
  API,
  BASE,
  body,
  freshAddress,
  from,
  migrator,
  signIn,
  withApiKeys,
  enrolled,
  type Built,
} from "../../test/service-account.js";
import { brandSchemaBytes } from "./contract.js";

const CHECKED_IN = new Uint8Array(
  readFileSync(new URL("../../openapi.json", import.meta.url)),
);
const PATHS = ["/api/v1/openapi.json", "/api/v1/brand.schema.json"];

const get = (
  app: Built["app"],
  path: string,
  headers: Record<string, string> = {},
) => from(app, path, { headers }, freshAddress());

/** The audit rows a principal has: the contract is no data request, so reading it adds none. */
async function auditRows(principal: string): Promise<number> {
  const { rows } = await migrator.query<{ count: string }>(
    "select count(*) from audit_event where principal_id = $1",
    [principal],
  );
  return Number(rows[0]?.count);
}

describe("the contract routes", () => {
  it.each(PATHS)(
    "answer %s 401 to a caller with no credential or a junk one",
    async (path) => {
      const w = await withApiKeys();
      const attempts: Record<string, string>[] = [
        {},
        { authorization: "Bearer junk" },
        { cookie: "better-auth.session_token=junk" },
      ];
      for (const headers of attempts) {
        const response = await get(w.built.app, path, headers);
        expect(response.status, JSON.stringify(headers)).toBe(401);
        expect(await body(response)).toEqual({ error: "unauthorized" });
      }
    },
  );

  it("serve the checked-in document and the brand schema to a session, an API key and an OAuth token, with no audit row", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const who = await body(await w.whoami(key));
    const principal = String(who.id);
    const before = await auditRows(principal);
    const viewer = await signIn(w.built, ["viewer"]);
    const credentials: Record<string, Record<string, string>> = {
      session: { cookie: viewer },
      "api key": { authorization: `Bearer ${key}` },
    };
    for (const [kind, headers] of Object.entries(credentials)) {
      const document = await get(w.built.app, PATHS[0] ?? "", headers);
      expect(document.status, kind).toBe(200);
      expect(document.headers.get("content-type"), kind).toContain(
        "application/json",
      );
      expect(new Uint8Array(await document.arrayBuffer()), kind).toEqual(
        CHECKED_IN,
      );
      const schema = await get(w.built.app, PATHS[1] ?? "", headers);
      expect(schema.status, kind).toBe(200);
      expect(new Uint8Array(await schema.arrayBuffer()), kind).toEqual(
        brandSchemaBytes(),
      );
    }
    expect(await auditRows(principal)).toBe(before);
  });

  it("serve a person's CLI token from the device flow", async () => {
    const w = await withApiKeys();
    const cookie = await signIn(w.built, ["viewer"]);
    const form = (fields: Record<string, string>, headers = {}) => ({
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });
    const started = await body(
      await from(
        w.built.app,
        "/api/auth/device/code",
        form({
          client_id: CLI_CLIENT_ID,
          scope: "metrics:read offline_access",
          resource: API,
        }),
      ),
    );
    const userCode = String(started.user_code);
    try {
      const signedIn = { cookie, origin: BASE };
      await from(
        w.built.app,
        "/device",
        form({ user_code: userCode }, signedIn),
      );
      await from(
        w.built.app,
        "/device",
        form({ user_code: userCode, decision: "approve" }, signedIn),
      );
      // The CLI polls once the interval has passed.
      await migrator.query(
        "update device_code set last_polled_at = null where user_code = $1",
        [userCode],
      );
      const tokens = await body(
        await from(
          w.built.app,
          "/api/auth/oauth2/token",
          form({
            client_id: CLI_CLIENT_ID,
            resource: API,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: String(started.device_code),
          }),
        ),
      );
      const token = String(tokens.access_token);
      expect(token).not.toBe("undefined");
      for (const path of PATHS) {
        const response = await get(w.built.app, path, {
          authorization: `Bearer ${token}`,
        });
        expect(response.status, path).toBe(200);
      }
    } finally {
      await migrator.query("delete from device_code where user_code = $1", [
        userCode,
      ]);
    }
  });

  it("serve a service account its OAuth access token", async () => {
    const w = await enrolled();
    const issued = await body(await w.token());
    const token = String(issued.access_token);
    for (const path of PATHS) {
      const response = await get(w.built.app, path, {
        authorization: `Bearer ${token}`,
      });
      expect(response.status, path).toBe(200);
    }
  });

  it("name both routes in the OpenAPI document they serve", () => {
    const { paths } = z
      .object({ paths: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(Buffer.from(CHECKED_IN).toString()));
    expect(Object.keys(paths)).toEqual(
      expect.arrayContaining([
        "/api/v1/openapi.json",
        "/api/v1/brand.schema.json",
      ]),
    );
  });
});

describe("the brand schema", () => {
  const schema = z
    .looseObject({})
    .parse(JSON.parse(Buffer.from(brandSchemaBytes()).toString()));
  const validate = new Ajv2020({ strict: false }).compile(schema);

  it("accepts the brand document mb build writes, and the keys it passes through", () => {
    const document = brandJson({ own_logo: true, kit: { anything: 1 } });
    expect(validate(document), JSON.stringify(validate.errors)).toBe(true);
  });

  it("refuses a document the api would refuse to load", () => {
    for (const bad of [
      brandJson({ modes: [] }),
      brandJson({ modes: ["light", "light", "dark"] }),
      brandJson({ default_mode: "sepia" }),
      brandJson({ week_starts: "someday" }),
      brandJson({ support: 7 }),
      brandJson({ paths: "/brand/mark.svg" }),
    ])
      expect(validate(bad), JSON.stringify(bad)).toBe(false);
  });
});
