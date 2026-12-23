import { type Context, Hono } from "hono";
import { z } from "zod";
import { answer, credentialRefusal } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  APP_PERSON_HEADER,
  appReadAnswer,
  appReadInput,
} from "../services/app-read-shapes.js";
import type { AppReads } from "../services/app-reads.js";
import type { Apps } from "../services/apps.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  nameInput,
  type RestEnv,
  text,
  validate,
} from "./validation.js";

// Who may call it (ownBrowserSession in services/apps.ts decides): a person's own browser session, never one viewing as someone.
callers("session", "create_app_token");
// A person's own browser session, or the app's service account (services/app-reads.ts decides).
callers("session_or_service_account", "read_app_data");

const readParams = z.object({ name: text(1024), read: text(1024) });
const readHeaders = z.object({
  /** The token the app's page was given for the person, when its server asks for them. */
  [APP_PERSON_HEADER]: z.string().min(1).max(8192).optional(),
});

const tokenInput = z.strictObject({
  /** The id of the person the page was drawn for, as GET /api/v1/me gives it. */
  person: z.string().min(1).max(256),
  /** The origin of the frame the token is for, as the shell gives it. */
  origin: z.string().min(1).max(512),
  /** One id for this opening of the app; the shell makes it. */
  visit: z.uuid(),
  /**
   * A name under the app's `provides`, for a page's live column, or under its
   * `views`, for a page's view: the token's `use` is then part:<name> and its
   * `permissions` that one's alone.
   */
  part: z.string().min(1).max(256).optional(),
});
const tokenAnswer = z.object({
  token: z.string(),
  /** Unix seconds. */
  expires_at: z.number().int(),
  /** The permissions the token names: the person's in the app, or the part's alone. */
  permissions: z.array(z.string()),
});

/**
 * The signed statement an app's page gets of the person in front of it, and
 * the reads an app's file declares.
 */
export function appRoutes(
  authenticate: Authenticate,
  resource: Resource,
  apps: Pick<Apps, "token">,
  /** Absent, the reads route is not served. */
  reads: AppReads | undefined,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  routes.post(
    "/apps/:name/token",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      c.set("principal", principal);
      return credentialRefusal(c, principal) ?? crossSite(c) ?? next();
    },
    describe(
      "create_app_token",
      {
        summary: "Get a token for an app on the screen",
        description:
          "For the web app's own shell. Signs who the person is and which of the app's permissions they hold, for 60 seconds and for the app's origin alone; this API takes no such token. An app the person may not open answers like one that does not exist. With part it signs for one live part or view of a page: use is part:<name>, only that one's permission is named, an unknown part answers 404 and a permission the person lacks 403. 409 app_changed means the person or the origin is no longer the one sent: read the shell again.",
      },
      tokenAnswer,
    ),
    validate("param", nameInput),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with person, origin, visit and, for a part, part.",
    ),
    validate("json", tokenInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await apps.token(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").name,
            c.req.valid("json"),
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  if (reads === undefined) return routes;
  routes.post(
    "/apps/:name/reads/:read",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      c.set("principal", principal);
      return credentialRefusal(c, principal) ?? crossSite(c) ?? next();
    },
    describe(
      "read_app_data",
      {
        summary: "Get the answer of a read an app declares",
        description:
          "Only what the app's reviewed file names: its metrics, its rows dimension, its filters and a period. There is no query to send. The web app's shell asks with the person's session (mb.read in the app's page). The app's server asks with the app's service account key and the person's token in metrics-book-person, and gets that person's answer. With the key alone it gets the service account's own numbers. A policy tag is masked unless the read lists it under unmask. for names whose numbers these are.",
      },
      appReadAnswer,
    ),
    validate("param", readParams),
    validate("query", emptyQuery),
    validate("header", readHeaders),
    jsonBody("Use a JSON object; {} reads with the declared defaults."),
    validate("json", appReadInput),
    (c) =>
      answer(c, async () => {
        const { name, read } = c.req.valid("param");
        return c.json(
          await reads.read(
            c.get("principal"),
            c.get("requestId"),
            name,
            read,
            c.req.valid("json"),
            c.req.valid("header")[APP_PERSON_HEADER],
          ),
          200,
          { "cache-control": "no-store" },
        );
      }),
  );
  return routes;
}
