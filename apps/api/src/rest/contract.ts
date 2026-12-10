import { readFileSync } from "node:fs";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { brandDocumentSchema } from "../brand/load.js";
import {
  describe,
  emptyQuery,
  validate,
  type RestEnv,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_openapi", "get_brand_schema");

/**
 * The checked-in OpenAPI document of this version (pnpm openapi writes it, the
 * image carries it beside dist/). Read on first use and kept.
 */
const OPENAPI_PATH = new URL("../../openapi.json", import.meta.url);

/** The brand document's JSON schema, generated from brandDocumentSchema in brand/load.ts. */
export function brandSchemaBytes(): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify(z.toJSONSchema(brandDocumentSchema, { io: "input" })),
  );
}

/**
 * The stack's own contract (spec D8): GET /openapi.json and GET
 * /brand.schema.json. Any principal may read them, a signed-out caller gets
 * the 401 every /api/v1 route gives. Neither is a data request, so neither is
 * decided by Cerbos or written to audit_event.
 */
export function contractRoutes(
  authenticate: Authenticate,
  resource: Resource,
  openapi: () => Uint8Array<ArrayBuffer> = (() => {
    let kept: Uint8Array<ArrayBuffer> | undefined;
    return () => (kept ??= new Uint8Array(readFileSync(OPENAPI_PATH)));
  })(),
) {
  const routes = new Hono<RestEnv>();
  const headers = {
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  const document = z.looseObject({});
  // The credential is checked before the query is read, as every route does.
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/openapi.json",
    credential,
    describe(
      "get_openapi",
      {
        summary: "Get this OpenAPI document",
        description: "The document of the running version.",
      },
      document,
    ),
    validate("query", emptyQuery),
    (c) => answer(c, () => Promise.resolve(c.body(openapi(), 200, headers))),
  );
  routes.get(
    "/brand.schema.json",
    credential,
    describe(
      "get_brand_schema",
      "Get the JSON schema of the brand document",
      document,
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, () =>
        Promise.resolve(c.body(brandSchemaBytes(), 200, headers)),
      ),
  );
  return routes;
}
