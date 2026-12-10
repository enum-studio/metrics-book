import { Hono, type Context } from "hono";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import {
  blockInput,
  folderId,
  folderInput,
  folderPatch,
  folderRemovedShape,
  folderRestoredShape,
  folderShape,
  itemChangedShape,
  itemPatch,
  restoreInput,
  savedChangeShape,
  savedItemInput,
  savedRemovedShape,
  savedShape,
  savedStateShape,
  savedTarget,
  stateQuery,
  type Saved,
} from "../services/saved.js";
import {
  callers,
  describe,
  emptyQuery,
  jsonBody,
  validate,
  type RestEnv,
} from "./validation.js";

// Who may call these (createGate in services/pins.ts decides): a person's own browser session or the CLI.
callers(
  "own_sign_in",
  "list_saved",
  "get_saved_state",
  "save_block",
  "create_saved_folder",
  "restore_saved_folder",
  "delete_saved_folder",
  "update_saved_folder",
  "remove_saved_item",
  "update_saved_item",
  "save_item",
);

/** A person's own saved folders and the items filed in them. */
export function savedRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: Saved,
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
    "/me/saved",
    read,
    describe("list_saved", "List your saved folders and items", savedShape),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.read(c.get("principal"), c.get("requestId")),
          200,
          noStore,
        ),
      ),
  );
  routes.get(
    "/me/saved/state",
    read,
    describe("get_saved_state", "Get whether items are saved", savedStateShape),
    validate("query", stateQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.state(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("query"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.post(
    "/me/saved/folders",
    write,
    describe("create_saved_folder", "Create a saved folder", folderShape),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with name and parent_id.",
      'Send {"name":"Board pack","parent_id":null}.',
    ),
    validate("json", folderInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.createFolder(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.post(
    "/me/saved/folders/restore",
    write,
    describe(
      "restore_saved_folder",
      "Restore a deleted saved folder",
      folderRestoredShape,
    ),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with the undo that deleting a folder returned.",
      'Send {"undo": <the undo from DELETE /me/saved/folders/{id}>}.',
    ),
    validate("json", restoreInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.restoreFolder(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.patch(
    "/me/saved/folders/:id",
    write,
    describe("update_saved_folder", "Update a saved folder", folderShape),
    validate("query", emptyQuery),
    validate("param", folderId),
    jsonBody(
      "Use a JSON object with name, parent_id or position.",
      'Send {"name":"Board pack 2027"}.',
    ),
    validate("json", folderPatch),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.updateFolder(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.delete(
    "/me/saved/folders/:id",
    write,
    describe(
      "delete_saved_folder",
      "Delete a saved folder",
      folderRemovedShape,
    ),
    validate("query", emptyQuery),
    validate("param", folderId),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.removeFolder(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("param"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.put(
    "/me/saved/items",
    write,
    describe("save_item", "Save an item", savedChangeShape),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with kind, target and folder_id.",
      'Send {"kind":"metric","target":"sales.net_sales","folder_id":null}.',
    ),
    validate("json", savedItemInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.saveItem(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.patch(
    "/me/saved/items",
    write,
    describe(
      "update_saved_item",
      "Move or rename a saved item",
      itemChangedShape,
    ),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with kind, target and any of folder_id, index and name.",
      'Send {"kind":"page","target":"sales/overview","index":0}.',
    ),
    validate("json", itemPatch),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.updateItem(
            c.get("principal"),
            c.get("requestId"),
            c.req.valid("json"),
          ),
          200,
          noStore,
        ),
      ),
  );
  routes.post(
    "/me/saved/blocks",
    write,
    describe("save_block", "Save a page block to your space", savedChangeShape),
    validate("query", emptyQuery),
    jsonBody(
      "Use a JSON object with page, place, filters and folder_id.",
      'Send {"page":"sales/overview","place":"0.1","filters":null,"folder_id":null}.',
    ),
    validate("json", blockInput),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.addBlock(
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
    "/me/saved/items",
    write,
    describe("remove_saved_item", "Remove a saved item", savedRemovedShape),
    validate("query", savedTarget),
    (c) =>
      answer(c, async () =>
        c.json(
          await service.removeItem(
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
