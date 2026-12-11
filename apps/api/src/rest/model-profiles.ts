import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { answer, credentialRefusal } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  type createModelProfiles,
  modelProfileAccepted,
  modelProfileAnswer,
  rawProfileName,
} from "../services/model-profiles.js";
import { modelPreviewName } from "../services/model-previews.js";
import {
  describe,
  emptyQuery,
  invalidInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
import type { Context } from "hono";
// Who may call these: any credential the resource takes
callers("any", "get_model_profile", "get_raw_table_profile");
// Who may call this (canRequest in services/model-profiles.ts): a person.
callers("person", "request_model_profile");

const path = "/catalog/models/:name/profile";
const params = z.strictObject({ name: modelPreviewName });

export function modelProfileRoutes(
  authenticate: Authenticate,
  resource: Resource,
  profiles: ReturnType<typeof createModelProfiles>,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  return routes
    .get(
      path,
      credential,
      describe(
        "get_model_profile",
        "Get a model's column profile",
        modelProfileAnswer,
      ),
      validate("param", params),
      validate("query", emptyQuery),
      (c) =>
        answer(c, async () => {
          c.header("Cache-Control", "private, no-store");
          return c.json(
            await profiles.get(
              c.get("principal"),
              c.req.valid("param").name,
              c.get("requestId"),
            ),
          );
        }),
    )
    .get(
      "/catalog/raw-tables/:name/profile",
      credential,
      describe(
        "get_raw_table_profile",
        "Get a raw table's column profile",
        modelProfileAnswer,
      ),
      validate("param", z.strictObject({ name: rawProfileName })),
      validate("query", emptyQuery),
      (c) =>
        answer(c, async () => {
          c.header("Cache-Control", "private, no-store");
          return c.json(
            await profiles.get(
              c.get("principal"),
              c.req.valid("param").name,
              c.get("requestId"),
              "raw_table",
            ),
          );
        }),
    )
    .post(
      path,
      credential,
      validate("param", params),
      validate("query", emptyQuery),
      describe(
        "request_model_profile",
        {
          summary: "Request a model's column profile",
          description:
            "Answers 202 while the isolated jobs lane makes the profile.",
        },
        modelProfileAccepted,
        202,
      ),
      async (c) => {
        const principal = c.get("principal");
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            if ((await c.req.text()).length !== 0)
              return invalidInput(
                c,
                "body",
                undefined,
                "This request takes no body.",
                "Send an empty POST.",
              );
            c.header("Cache-Control", "private, no-store");
            return c.json(
              await profiles.request(
                principal,
                c.req.valid("param").name,
                c.get("requestId"),
              ),
              202,
            );
          })
        );
      },
    );
}
