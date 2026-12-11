import { Hono } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  type createModelPreviews,
  modelPreviewAnswer,
  modelPreviewName,
  rawPreviewName,
} from "../services/model-previews.js";
import {
  describe,
  emptyQuery,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_model_preview", "get_raw_table_preview");

export function modelPreviewRoutes(
  authenticate: Authenticate,
  resource: Resource,
  previews: ReturnType<typeof createModelPreviews>,
) {
  return new Hono<RestEnv>()
    .get(
      "/catalog/models/:name/preview",
      async (c, next) => {
        c.set("principal", await authenticate(c, resource));
        return next();
      },
      describe(
        "get_model_preview",
        "Get a preview of a model's rows",
        modelPreviewAnswer,
      ),
      validate("param", z.strictObject({ name: modelPreviewName })),
      validate("query", emptyQuery),
      (c) =>
        answer(c, async () => {
          c.header("Cache-Control", "private, no-store");
          return c.json(
            await previews.get(
              c.get("principal"),
              c.req.valid("param").name,
              c.get("requestId"),
            ),
          );
        }),
    )
    .get(
      "/catalog/raw-tables/:name/preview",
      async (c, next) => {
        c.set("principal", await authenticate(c, resource));
        return next();
      },
      describe(
        "get_raw_table_preview",
        "Get a preview of a raw table's rows",
        modelPreviewAnswer,
      ),
      validate("param", z.strictObject({ name: rawPreviewName })),
      validate("query", emptyQuery),
      (c) =>
        answer(c, async () => {
          c.header("Cache-Control", "private, no-store");
          return c.json(
            await previews.get(
              c.get("principal"),
              c.req.valid("param").name,
              c.get("requestId"),
              "raw_table",
            ),
          );
        }),
    );
}
