import { callers } from "./validation.js";
import { Hono } from "hono";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { describe } from "./validation.js";
import { answer } from "../admin/routes.js";
import type { OpsAction } from "../services/ops-contracts.js";
import { notFound } from "../services/query.js";
import {
  reviewReport,
  type ReviewReport,
} from "../services/sync-review-verifier.js";

// Who may call these (createOpsAction in services/ops-action.ts decides): a person's session, the CLI or a service account, never a declared app or a connector.
callers("no_app", "read_sync_review");

/** 14 mounts at /api/v1/verify; 16 supplies only the read closure, never the verifier. */
export function verifyRoutes(
  authenticate: Authenticate,
  resource: Resource,
  deps: {
    act: OpsAction;
    read: () => Promise<ReviewReport>;
  },
) {
  const routes = new Hono<AppEnv>();
  routes.get(
    "/review",
    describe("read_sync_review", "Read the sync review", reviewReport),
    async (c) => {
      c.header("cache-control", "no-store");
      const principal = await authenticate(c, resource);
      return answer(c, async () =>
        c.json(
          await deps.act(
            { principal, requestId: c.get("requestId") },
            "read",
            "deployment_review",
            async () => {
              // No selector may reveal whether another project or hidden sync exists.
              if (c.req.url.includes("?")) throw notFound("ops_not_found");
              return deps.read();
            },
          ),
        ),
      );
    },
  );
  return routes;
}
