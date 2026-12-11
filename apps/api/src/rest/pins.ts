import { Hono, type Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  pinChangeShape,
  pinOrder,
  pinsShape,
  pinTarget,
  type Pins,
} from "../services/pins.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call these (createGate in services/pins.ts decides): a person's own browser session or the CLI.
callers("own_sign_in", "list_pins", "add_pin", "remove_pin", "reorder_pins");

/** A person's own pins: read, add, reorder and remove. */
export function pinRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: Pins,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  const noStore = { "cache-control": "no-store" };
  const read = async (c: Context<RestEnv>, next: () => Promise<void>) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  const write = async (c: Context<RestEnv>, next: () => Promise<void>) => {
    c.set("principal", await authenticate(c, resource));
    return crossSite(c) ?? next();
  };
  routes.get(
    "/me/pins",
    read,
    describe("list_pins", "List your pins", pinsShape),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.list(c.get("principal"), c.get("requestId")),
          200,
          noStore,
        ),
      ),
  );
  routes.post(
    "/me/pins",
    write,
    describe("add_pin", "Add a pin", pinChangeShape),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with kind and target.",
      'Send {"kind":"metric","target":"sales.net_sales"}.',
    ),
    validate("json", pinTarget),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.add(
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
    "/me/pins",
    write,
    describe("reorder_pins", "Reorder your pins", pinChangeShape),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with order and revision.",
      'Send {"order":[{"kind":"metric","target":"sales.net_sales"}],"revision":"<revision from GET /me/pins>"}.',
    ),
    validate("json", pinOrder),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.reorder(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.delete(
    "/me/pins",
    write,
    describe("remove_pin", "Remove a pin", pinChangeShape),
    validate("query", pinTarget),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.remove(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("query"),
          ),
          200,
          noStore,
        ),
      ),
  );
  return routes;
}
