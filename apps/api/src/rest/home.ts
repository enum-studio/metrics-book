import { Hono, type Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  homePreferences,
  homePreferencesInput,
  type Home,
} from "../services/home.js";
import {
  recentRecorded,
  recentTarget,
  type Recents,
} from "../services/recents.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call these (services/pins.ts createGate and services/recents.ts decide): a person's own browser session or the CLI.
callers("own_sign_in", "record_visit", "set_home_preferences");

/**
 * A person's own writes for their home: a visit for Recent and the kinds
 * Needs attention holds. Both take the person's own browser or mb-cli
 * sign-in only and are refused during an impersonation; the home itself is
 * read through GET /me/home.
 */
export function homeRoutes(
  authenticate: Authenticate,
  resource: Resource,
  recents: Recents,
  home: Home,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  const noStore = { "cache-control": "no-store" };
  const write = async (c: Context<RestEnv>, next: () => Promise<void>) => {
    c.set("principal", await authenticate(c, resource));
    return crossSite(c) ?? next();
  };
  routes.post(
    "/me/recents",
    write,
    describe(
      "record_visit",
      "Record a visit to a page or report",
      recentRecorded,
    ),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with kind and target.",
      'Send {"kind":"metric","target":"sales.net_sales"}.',
    ),
    validate("json", recentTarget),
    (c) =>
      answer(c, async () =>
        c.json(
          await recents.record(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.put(
    "/me/home/preferences",
    write,
    describe("set_home_preferences", "Set your home choices", homePreferences),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with attention.",
      'Send {"attention":["alerts","data_health"]}.',
    ),
    validate("json", homePreferencesInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await home.setPreferences(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  return routes;
}
