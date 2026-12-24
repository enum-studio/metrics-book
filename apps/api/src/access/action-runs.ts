import type { AccessResource } from "./authorize.js";
import { actionResource, type CatalogAction } from "./page-catalog.js";
import type { Principal } from "./principal.js";

/**
 * Who may run an action. The one place that turns an action into the question Cerbos
 * is asked about it, for a press, a release and every list: `run` on the action, or
 * for an app's operation `hold` on the permission that the app's file gives it. An
 * action on an app has no roles of its own, so a place that still asked `run` of it
 * would refuse everyone.
 */

/** What is asked of each kind of resource that `runResource` gives. */
export const RUNS = {
  action: ["run"],
  app_permission: ["hold"],
} as const satisfies Partial<Record<AccessResource["kind"], readonly string[]>>;

/** One permission of an app, as Cerbos is told of it wherever it is asked. */
export const permissionResource = (
  app: string,
  permission: string,
  declared: {
    roles: readonly string[];
    writes?: boolean | undefined;
    sensitive?: boolean | undefined;
  },
): AccessResource => ({
  kind: "app_permission",
  id: `${app}.${permission}`,
  attr: {
    app,
    permission,
    roles: [...declared.roles],
    writes: declared.writes === true,
    sensitive: declared.sensitive === true,
  },
});

export function runResource(action: CatalogAction): AccessResource {
  const { target } = action;
  if (!("app" in target)) return actionResource(action);
  const { app, permission, roles, sensitive } = target;
  // An operation's permission writes; the catalog does not load otherwise.
  return permissionResource(app, permission, {
    roles,
    sensitive,
    writes: true,
  });
}

/**
 * Whether nobody but a person may run it and this caller is none. It is refused here,
 * whatever a project's policy says of service accounts.
 */
export const onlyForPeople = (
  principal: Pick<Principal, "kind">,
  action: Pick<CatalogAction, "target">,
): boolean => "app" in action.target && principal.kind !== "person";
