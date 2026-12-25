import { type Context, Hono } from "hono";
import { z } from "zod";
import { answer, credentialRefusal } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { guestOf, newGuest } from "../auth/guest.js";
import {
  APP_PERSON_HEADER,
  appMetricsAnswer,
  appReadAnswer,
  appReadInput,
} from "../services/app-read-shapes.js";
import type { AppReads } from "../services/app-reads.js";
import {
  appPeopleAnswer,
  appWorkAnswer,
  appWorkInput,
  appWorkKey,
  myWorkAnswer,
} from "../services/app-work-shapes.js";
import type { AppWork } from "../services/app-work.js";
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

// Who may call it (ownBrowserSession in services/apps.ts decides): a person's own browser session, never one viewing as someone. On an open demo also a guest, for an app that takes them.
callers("session", "create_app_token");
// A person's own browser session, or the app's service account (services/app-reads.ts decides).
callers("session_or_service_account", "read_app_data");
// A person's own browser session, never one viewing as someone (services/app-reads.ts decides).
callers("session", "read_app_metrics");
// The service account the app's file names, and no person (services/app-work.ts decides).
callers("service_account", "set_app_work", "end_app_work", "list_app_people");
// A person's own browser session, never one viewing as someone (services/app-work.ts decides).
callers("session", "list_own_work");

const readParams = z.object({ name: text(1024), read: text(1024) });
const readHeaders = z.object({
  /** The token the app's page was given for the person, when its server asks for them. */
  [APP_PERSON_HEADER]: z.string().min(1).max(8192).optional(),
});

const workParams = z.object({
  name: text(1024),
  work: text(256),
  key: appWorkKey,
});
const peopleQuery = z.strictObject({ permission: text(256) });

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
 * The signed statement an app's page gets of the person in front of it, the
 * reads an app's file declares, and the work an app's server sets for people.
 */
export function appRoutes(
  authenticate: Authenticate,
  resource: Resource,
  apps: Pick<Apps, "token">,
  /** Absent, the reads route is not served. */
  reads: AppReads | undefined,
  /** Absent, the work and people routes are not served. */
  work: AppWork | undefined,
  crossSite: (c: Context) => Response | null,
  /** The apps an anonymous visitor may open, and what signs their own id (auth/guest.ts). */
  guests: { guestApps: ReadonlySet<string>; guestKey: Buffer },
) {
  const routes = new Hono<RestEnv>();
  /**
   * Whether this is an open demo's visitor at an app that takes guests. The gate
   * let nobody else without a credential come this far, and this does not rest on it.
   */
  const visiting = (c: Context<RestEnv>) =>
    c.get("principal").kind === "anonymous" &&
    guests.guestApps.has(c.req.param("name") ?? "");
  if (work !== undefined)
    workRoutes(routes, authenticate, resource, work, crossSite);
  routes.post(
    "/apps/:name/token",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      c.set("principal", principal);
      return (
        (visiting(c) ? null : credentialRefusal(c, principal)) ??
        crossSite(c) ??
        next()
      );
    },
    describe(
      "create_app_token",
      {
        summary: "Get a token for an app on the screen",
        description:
          "For the web app's own shell. Signs who the person is and which of the app's permissions they hold, for 60 seconds and for the app's origin alone; this API takes no such token. An app the person may not open answers like one that does not exist. With part it signs for one live part or view of a page: use is part:<name>, only that one's permission is named, an unknown part answers 404 and a permission the person lacks 403. 409 app_changed means the person or the origin is no longer the one sent: read the shell again. On an open demo a visitor without a sign-in gets one too, for an app with a permission marked guests: true: use is guest, sub is guest:<id>, an id that lasts a day in a cookie of this route alone, and part is refused.",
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
      answer(c, async () => {
        const held = visiting(c)
          ? guestOf(guests.guestKey, c.req.header("cookie"))
          : undefined;
        const made =
          visiting(c) && held === undefined
            ? newGuest(guests.guestKey)
            : undefined;
        const signed = await apps.token(
          c.get("principal"),
          c.get("requestId"),
          c.req.valid("param").name,
          c.req.valid("json"),
          held ?? made?.id,
        );
        return c.json(signed, 200, {
          "cache-control": "no-store",
          ...(made !== undefined && { "set-cookie": made.cookie }),
        });
      }),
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
  routes.get(
    "/apps/:name/metrics",
    async (c, next) => {
      const principal = await authenticate(c, resource);
      c.set("principal", principal);
      return credentialRefusal(c, principal) ?? crossSite(c) ?? next();
    },
    describe(
      "read_app_metrics",
      {
        summary: "Get the words of the metrics of an app's reads",
        description:
          "For the web app's own shell, for mb.format, mb.change and mb.metricName in the app's page. The metrics of the reads of the app's file that the person holds: name, label, number format, unit, which way is good and the card's sentence. A metric the person may not see is left out, and nothing says so. A person's own browser session alone: an app they may not open answers like one that does not exist, and a paused one answers apps.paused.",
      },
      appMetricsAnswer,
    ),
    validate("param", nameInput),
    validate("query", emptyQuery),
    validate("header", readHeaders),
    (c) =>
      answer(c, async () =>
        c.json(
          await reads.metrics(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").name,
            c.req.valid("header")[APP_PERSON_HEADER],
          ),
          200,
          { "cache-control": "no-store" },
        ),
      ),
  );
  return routes;
}

/** What waits for people in the apps, and who an app can give it to (D9, D10). */
function workRoutes(
  routes: Hono<RestEnv>,
  authenticate: Authenticate,
  resource: Resource,
  work: AppWork,
  crossSite: (c: Context) => Response | null,
) {
  const signedIn = async (c: Context<RestEnv>, next: () => Promise<void>) => {
    const principal = await authenticate(c, resource);
    c.set("principal", principal);
    return credentialRefusal(c, principal) ?? crossSite(c) ?? next();
  };
  const noStore = { "cache-control": "no-store" };
  // Stands before every check of what was sent, so a malformed call is counted too.
  const counted =
    (operation: "set_app_work" | "end_app_work" | "list_app_people") =>
    async (c: Context<RestEnv>, next: () => Promise<void>) => {
      const { name = "", work: kind = "", key = "" } = c.req.param();
      try {
        await work.admit(
          c.get("principal"),
          c.get("requestId"),
          operation,
          name,
          operation === "list_app_people"
            ? { permission: c.req.query("permission") ?? "" }
            : { work: kind, key },
        );
      } catch (refused) {
        return answer(c, () => {
          throw refused;
        });
      }
      return next();
    };
  routes.put(
    "/apps/:name/work/:work/:key",
    signedIn,
    counted("set_app_work"),
    describe(
      "set_app_work",
      {
        summary: "Say that something waits for an app's people",
        description:
          "For the app's own server, with the key of the service account apps/<name>.yml names. The key is the app's own name for the piece, such as an order's number; setting an open one again updates it. for is up to 50 people by id, or everyone who holds a permission, narrowed by where to those whose assigned values match. A person sees it only if they also hold the permission of what it opens and of the screen its work stands on. The title is one line of plain text without a web address. The answer never says whether a named person exists. 409 app_work_limit means the app has too many open pieces.",
      },
      appWorkAnswer,
    ),
    validate("param", workParams),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with for, title, open and, if it has one, due.",
    ),
    validate("json", appWorkInput),
    (c) =>
      answer(c, async () => {
        const { name, work: kind, key } = c.req.valid("param");
        return c.json(
          await work.set(
            c.get("principal"),
            c.get("requestId"),
            name,
            kind,
            key,
            c.req.valid("json"),
          ),
          200,
          noStore,
        );
      }),
  );
  routes.delete(
    "/apps/:name/work/:work/:key",
    signedIn,
    counted("end_app_work"),
    describe(
      "end_app_work",
      {
        summary: "Say that something no longer waits",
        description:
          "For the app's own server, as set_app_work. It leaves every list and count at once. A key that is not open answers the same, so a call can be repeated.",
      },
      appWorkAnswer,
    ),
    validate("param", workParams),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const { name, work: kind, key } = c.req.valid("param");
        return c.json(
          await work.end(
            c.get("principal"),
            c.get("requestId"),
            name,
            kind,
            key,
          ),
          200,
          noStore,
        );
      }),
  );
  routes.get(
    "/apps/:name/people",
    signedIn,
    counted("list_app_people"),
    describe(
      "list_app_people",
      {
        summary: "List who holds a permission in an app",
        description:
          "For the app's own server, with the key of the service account apps/<name>.yml names: the id, name and permissions of those who hold the permission in this app and have signed in here once, and of nobody else. Never an address: a person without a name of their own is Unnamed person. An answer is up to a minute old. complete is false when more people have access here than were looked at.",
      },
      appPeopleAnswer,
    ),
    validate("param", nameInput),
    validate("query", peopleQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await work.people(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param").name,
            c.req.valid("query").permission,
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.get(
    "/me/work",
    signedIn,
    describe(
      "list_own_work",
      {
        summary: "List what waits for you in the apps",
        description:
          "For the web app: the open pieces of work the person's apps set for them, at most 200, and how many wait on each screen of an app they may open. link is the address here that opens the piece.",
      },
      myWorkAnswer,
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await work.mine(c.get("principal"), c.get("requestId")),
          200,
          noStore,
        ),
      ),
  );
}
