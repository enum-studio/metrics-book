import { randomUUID } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { generateOpenApiDocument } from "../../scripts/openapi.js";
import {
  apiKeys,
  BASE,
  body,
  build,
  declaration,
  from,
  keys,
  migrator,
  newKey,
  signIn,
} from "../../test/service-account.js";

const ACCOUNT_PATH = "/api/v1/admin/service-accounts/{name}";
const OPERATIONS = [
  ["/api/v1/admin/connections", "get", "list_connections", 200],
  ["/api/v1/admin/connections/{id}", "delete", "revoke_connection", 200],
  [`${ACCOUNT_PATH}/keys`, "post", "add_service_account_key", 201],
  [`${ACCOUNT_PATH}/keys/{kid}`, "delete", "revoke_service_account_key", 200],
  [`${ACCOUNT_PATH}/api-keys`, "post", "create_service_account_api_key", 201],
  [
    `${ACCOUNT_PATH}/api-keys/{id}`,
    "delete",
    "revoke_service_account_api_key",
    200,
  ],
] as const;
const object = z.record(z.string(), z.unknown());
const DOCUMENT_ID = "https://openapi.invalid/admin.json";

async function contract() {
  const document = await generateOpenApiDocument();
  const ajv = new Ajv2020({ strict: false });
  ajv.addSchema({ ...document, $id: DOCUMENT_ID });
  const operation = (path: string, method: string) =>
    object.parse(object.parse(document.paths[path])[method]);
  const schemaAt = (path: string, method: string, location: string) =>
    ajv.compile({
      $ref: `${DOCUMENT_ID}#/paths/${path.replaceAll("/", "~1")}/${method}/${location}/content/application~1json/schema`,
    });
  return { document, operation, schemaAt };
}

it("documents_admin_success_and_request_bodies", async () => {
  const { document, operation, schemaAt } = await contract();
  expect(document.openapi).toBe("3.1.0");
  for (const [path, method, id, status] of OPERATIONS) {
    const described = operation(path, method);
    expect(described.operationId).toBe(id);
    const response = object.parse(object.parse(described.responses)[status]);
    expect(object.parse(response.content)["application/json"]).toBeDefined();
    expect(schemaAt(path, method, `responses/${String(status)}`)).toBeTypeOf(
      "function",
    );
    if (method === "post") {
      expect(object.parse(described.requestBody).content).toBeDefined();
      expect(schemaAt(path, method, "requestBody")).toBeTypeOf("function");
    }
  }
  expect(operation("/api/v1/admin/audit", "get").responses).toMatchObject({
    "200": { description: "The authorized result." },
  });
  expect(
    object.parse(
      object.parse(operation("/api/v1/admin/audit", "get").responses)["200"],
    ).content,
  ).toBeDefined();
  expect(
    object.parse(
      object.parse(operation("/api/v1/admin/audit", "get").responses)["200"],
    ).content,
  ).toMatchObject({
    "application/json": { schema: { $ref: "#/components/schemas/AuditPage" } },
  });
  const components = object.parse(object.parse(document.components).schemas);
  const properties = object.parse(
    object.parse(components.CreatedApiKey).properties,
  );
  expect(object.parse(properties.key).description).toMatch(/sensitive.*once/i);
});

it("documents one public JWK and an optional integer API key expiry", async () => {
  const { operation, schemaAt } = await contract();
  const publicKey = schemaAt(`${ACCOUNT_PATH}/keys`, "post", "requestBody");
  expect(
    object.parse(operation(`${ACCOUNT_PATH}/keys`, "post").requestBody)
      .required,
  ).toBe(true);
  for (const alg of ["EdDSA", "ES256"] as const) {
    const pair = await newKey(alg);
    expect(publicKey(pair.jwk)).toBe(true);
    expect(publicKey({ ...pair.jwk, kid: pair.kid, alg, use: "sig" })).toBe(
      true,
    );
    for (const invalid of [
      { keys: [pair.jwk] },
      { ...pair.jwk, d: "private-member-refused" },
      { ...pair.jwk, alg: "HS256" },
      { ...pair.jwk, use: "enc" },
    ])
      expect(publicKey(invalid)).toBe(false);
  }
  expect(publicKey({ kty: "RSA", n: "unsupported", e: "AQAB" })).toBe(false);
  expect(publicKey({ kty: "EC", crv: "P-256", x: "missing-y" })).toBe(false);
  const expiry = schemaAt(`${ACCOUNT_PATH}/api-keys`, "post", "requestBody");
  expect(
    object.parse(operation(`${ACCOUNT_PATH}/api-keys`, "post").requestBody)
      .required,
  ).toBe(false);
  expect(expiry({})).toBe(true);
  expect(expiry({ expires_in_days: 30 })).toBe(true);
  for (const invalid of [
    { expires_in_days: 1.5 },
    { expires_in_days: "30" },
    { extra: true },
  ])
    expect(expiry(invalid)).toBe(false);
});

it("validates real admin success responses against the generated schemas", async () => {
  const { schemaAt } = await contract();
  const declared = declaration({
    credential_kinds: ["key_pair", "api_key"],
    max_key_age_days: 30,
  });
  const built = build([declared]);
  await built.sync();
  const cookie = await signIn(built, ["admin"]);
  const check = async (
    path: string,
    method: string,
    response: Response,
    status: number,
  ) => {
    expect(response.status).toBe(status);
    const answer = await body(response);
    // Assert only the validation result: a failed test must never print the one-time key.
    const validate = schemaAt(path, method, `responses/${String(status)}`);
    expect(validate(answer)).toBe(true);
    for (const field of Object.keys(answer)) {
      expect(
        validate(
          Object.fromEntries(
            Object.entries(answer).filter(([key]) => key !== field),
          ),
        ),
      ).toBe(false);
    }
    expect(validate({ ...answer, unexpected: true })).toBe(false);
    return answer;
  };
  await check(
    "/api/v1/admin/audit",
    "get",
    await from(built.app, "/api/v1/admin/audit", { headers: { cookie } }),
    200,
  );
  for (const alg of ["EdDSA", "ES256"] as const) {
    const pair = await newKey(alg);
    await check(
      `${ACCOUNT_PATH}/keys`,
      "post",
      await keys(built, cookie, declared.name, "POST", pair.jwk),
      201,
    );
    await check(
      `${ACCOUNT_PATH}/keys/{kid}`,
      "delete",
      await keys(built, cookie, declared.name, "DELETE", undefined, pair.kid),
      200,
    );
  }
  // Keep one public key live so the connection list exercises both credential kinds.
  const pair = await newKey();
  await check(
    `${ACCOUNT_PATH}/keys`,
    "post",
    await keys(built, cookie, declared.name, "POST", pair.jwk),
    201,
  );
  for (const payload of [undefined, { expires_in_days: 7 }]) {
    const made = await check(
      `${ACCOUNT_PATH}/api-keys`,
      "post",
      await apiKeys(built, cookie, declared.name, "POST", payload),
      201,
    );
    const days = (Date.parse(String(made.expires_at)) - Date.now()) / 864e5;
    expect(Math.round(days)).toBe(payload === undefined ? 30 : 7);
    expect(
      typeof made.key === "string" &&
        /^mb_sk_[A-Za-z0-9_-]{43}$/.test(made.key),
    ).toBe(true);
    const listed = await check(
      "/api/v1/admin/connections",
      "get",
      await from(built.app, "/api/v1/admin/connections", {
        headers: { cookie },
      }),
      200,
    );
    const credentials = z
      .array(object)
      .parse(listed.service_account_credentials)
      .filter((credential) => credential.account === declared.name);
    expect(credentials.map((credential) => credential.kind).sort()).toEqual([
      "api_key",
      "key_pair",
    ]);
    await check(
      `${ACCOUNT_PATH}/api-keys/{id}`,
      "delete",
      await apiKeys(
        built,
        cookie,
        declared.name,
        "DELETE",
        undefined,
        String(made.id),
      ),
      200,
    );
  }
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (session === null) throw new Error("Test admin has no session");
  const client = randomUUID();
  const consent = randomUUID();
  try {
    await migrator.query(
      `insert into oauth_client (id, client_id, name, redirect_uris, token_endpoint_auth_method)
       values ($1, $1, null, array['https://client.example.invalid/callback'], 'none')`,
      [client],
    );
    await migrator.query(
      `insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at)
       values ($1, $2, $3, array['metrics:read'], now(), now())`,
      [consent, client, session.user.id],
    );
    const listed = await check(
      "/api/v1/admin/connections",
      "get",
      await from(built.app, "/api/v1/admin/connections", {
        headers: { cookie },
      }),
      200,
    );
    expect(
      z
        .array(object)
        .parse(listed.connections)
        .some((connection) => connection.id === `consent_${consent}`),
    ).toBe(true);
    await check(
      "/api/v1/admin/connections/{id}",
      "delete",
      await from(built.app, `/api/v1/admin/connections/consent_${consent}`, {
        method: "DELETE",
        headers: { cookie, origin: BASE },
      }),
      200,
    );
  } finally {
    await migrator.query("delete from oauth_revocation where client_id = $1", [
      client,
    ]);
    await migrator.query("delete from oauth_client where client_id = $1", [
      client,
    ]);
  }
});

it("refuses malformed admin input by authorization before revealing input details", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  for (const [path, method] of OPERATIONS) {
    const response = await from(
      built.app,
      path.replaceAll(/\{[^}]+\}/g, "malformed!"),
      {
        method: method.toUpperCase(),
        headers: { cookie, origin: BASE, "content-type": "application/json" },
        ...(method === "post" && { body: "{not-json" }),
      },
    );
    expect(response.status).toBe(403);
    expect((await body(response)).error).toBe("forbidden");
  }
});
