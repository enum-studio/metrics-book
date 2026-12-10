import { Hono, type Context } from "hono";
import { z } from "zod";
import { describeRoute, resolver } from "hono-openapi";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { bodyLimit } from "../http/body-limit.js";
import { originCheck } from "../http/origin-check.js";
import { OPS_WRITE_SCOPE } from "../auth/oauth.js";
import {
  callers,
  emptyQuery,
  describe,
  operationScopes,
  validate,
  jsonBody,
} from "./validation.js";
import {
  syncDiscardBody,
  syncRequest,
  syncRunBody,
  type SyncRequests,
} from "../services/sync-requests.js";

// Who may call these (createSyncRequests decides, through createOpsAction): the
// reads take a person or a service account and never a declared app or a
// connector; a request is a person's, through the session or a CLI token that
// holds ops:write.
callers("no_app", "list_syncs", "sync_status");
callers("person", "sync_run", "sync_discard");
for (const id of ["sync_run", "sync_discard"])
  operationScopes.set(id, [OPS_WRITE_SCOPE]);

export function syncRoutes(
  authenticate: Authenticate,
  resource: Resource,
  sessionCookie: string,
  service: SyncRequests,
  address: (c: Context<AppEnv>) => Promise<string | null>,
) {
  const routes = new Hono<AppEnv>();
  const credential = async (c: Context<AppEnv>, next: () => Promise<void>) => {
    c.header("cache-control", "no-store");
    c.set("principal", await authenticate(c, resource));
    await next();
  };
  const context = (c: Context<AppEnv>) => ({
    principal: c.get("principal"),
    requestId: c.get("requestId"),
  });
  routes.get(
    "/",
    credential,
    describe(
      "list_syncs",
      "List syncs",
      z.object({ syncs: z.array(z.string()) }),
    ),
    validate("query", emptyQuery),
    (c) => answer(c, async () => c.json(await service.list(context(c)))),
  );
  routes.get(
    "/:name",
    credential,
    describe("sync_status", "Get the status of a sync", syncRequest),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await service.status(context(c), c.req.param("name"))),
      ),
  );
  for (const discard of [false, true]) {
    const schema = discard ? syncDiscardBody : syncRunBody;
    routes.post(
      `/:name/${discard ? "discard" : "run"}`,
      credential,
      originCheck(new URL(resource.url).origin, sessionCookie),
      bodyLimit(16384),
      describe(
        discard ? "sync_discard" : "sync_run",
        discard
          ? {
              summary: "Discard a sync's pending run",
              description: "Answers 202; the isolated jobs lane does the work.",
            }
          : {
              summary: "Run a sync",
              description:
                "A sync is a data request: it is decided and audited before any row is read. Answers 202; the isolated jobs lane sends.",
            },
        syncRequest,
        202,
      ),
      describeRoute({
        requestBody: {
          required: true,
          content: { "application/json": { schema: resolver(schema) } },
        },
      }),
      validate("query", emptyQuery),
      jsonBody("Use a JSON sync body."),
      (c) =>
        answer(c, async () =>
          c.json(
            await service.enqueue(
              context(c),
              c.req.param("name"),
              await c.req.json<unknown>(),
              discard,
              await address(c),
            ),
            202,
          ),
        ),
    );
  }
  return routes;
}
