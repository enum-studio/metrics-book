import { Hono, type Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import {
  alertPreviewInput,
  alertPreviewShape,
  type AlertPreviewService,
} from "../services/alert-preview.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call this: any credential for a project rule, as GET /alerts; a
// draft, personal or team rule needs a person signed in as themselves, which
// services/alert-preview.ts decides.
callers("any", "preview_alert");

export function alertPreviewRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: AlertPreviewService,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  routes.post(
    "/alerts/preview",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return crossSite(c) ?? next();
    },
    describe(
      "preview_alert",
      "Preview an alert rule over its recent periods",
      alertPreviewShape,
    ),
    validate("query", emptyQuery),
    jsonBody(
      "Send one of draft, personal, team or rule, and optionally periods.",
      'Use {"rule":"<name>"} or {"draft":{"metric":"<dataset>.<metric>","when":{"above":100},"grain":"week"}}.',
    ),
    validate("json", alertPreviewInput),
    (c) =>
      withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
        answer(c, async () => {
          const preview = await service.preview(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
            responseSignal,
          );
          return bufferedQueryResponse(Buffer.from(JSON.stringify(preview)), {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
        }),
      ),
  );
  return routes;
}
