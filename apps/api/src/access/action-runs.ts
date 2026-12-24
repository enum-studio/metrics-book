import type { AccessResource, Does } from "./authorize.js";
import {
  actionResource,
  askingOf,
  type CatalogAction,
} from "./page-catalog.js";
import type { Principal } from "./principal.js";

/**
 * Who may run an action. The one place that turns an action into the question Cerbos
 * is asked about it, for a press, a release and every list: `run` on the action, or
 * for an app's operation whether they hold the permission that the app's file gives it. An
 * action on an app has no roles of its own, so a place that still asked `run` of it
 * would refuse everyone.
 */

type Asked = Partial<Record<AccessResource["kind"], readonly string[]>>;

/**
 * What is asked of each kind of resource that `permissionResources` gives. Holding a
 * permission takes a yes to every one of them.
 */
export const HOLDS = {
  app_permission: ["hold"],
  action: ["submit"],
} as const satisfies Asked;

const RUNS = { action: ["run"] } as const satisfies Asked;
/** What is asked of each kind of resource that `runResources` gives for the action. */
export const runsOf = ({ target }: Pick<CatalogAction, "target">): Asked =>
  "app" in target ? HOLDS : RUNS;

/**
 * One permission of an app, as Cerbos is told of it wherever it is asked. One with
 * `policy:` is asked a second time, as `submit` of that policy, which lies with the
 * actions' own (access/policies/actions/). Cerbos denies where no such file is there.
 */
export const permissionResources = (
  app: string,
  permission: string,
  declared: {
    roles: readonly string[];
    writes?: boolean | undefined;
    sensitive?: boolean | undefined;
    policy?: string | undefined;
  },
): AccessResource[] => {
  const id = `${app}.${permission}`;
  const attr = {
    app,
    permission,
    roles: [...declared.roles],
    writes: declared.writes === true,
    sensitive: declared.sensitive === true,
  };
  return [
    { kind: "app_permission", id, attr },
    ...(declared.policy === undefined
      ? []
      : [
          {
            kind: "action" as const,
            id,
            policyVersion: declared.policy,
            attr,
          },
        ]),
  ];
};

/** The version of the Cerbos policies that decide for a guest. Only the demo's sample ships any. */
const GUEST_POLICY = "guest";

/**
 * A question about an app or one of its permissions, as it is asked for a guest of an
 * open demo. Without a file of that version Cerbos denies, so a project opens nothing
 * to guests by the word in its app's file alone.
 */
export const askedForGuest = (resource: AccessResource): AccessResource =>
  resource.kind === "action"
    ? resource
    : {
        ...resource,
        policyVersion: GUEST_POLICY,
        attr: { ...resource.attr, guests: true },
      };

/** Whoever may run the action gets a yes to each of these. */
export function runResources(
  action: CatalogAction,
  /** Whose question it is: a guest's is asked of the guest policies. */
  { guest }: Pick<Principal, "guest"> = {},
  /** What this request does, where only the request says: a write to a record. */
  does?: Does,
): AccessResource[] {
  if (guest !== undefined)
    return runResources(action, {}, does).map(askedForGuest);
  const { target } = action;
  const asking = askingOf(action, does);
  if (!("app" in target)) return [{ ...actionResource(action), asking }];
  const { app, permission, roles, sensitive, policy } = target;
  // An operation's permission writes; the catalog does not load otherwise.
  return permissionResources(app, permission, {
    roles,
    sensitive,
    writes: true,
    policy,
  }).map((resource) => ({ ...resource, asking }));
}

/**
 * Whether nobody but a person may run it and this caller is none. It is refused here,
 * whatever a project's policy says of service accounts. A guest of an open demo is held
 * to the actions that take guests, and to no other of any kind (guestActionsOf).
 */
export const onlyForPeople = (
  principal: Pick<Principal, "kind" | "guest">,
  action: Pick<CatalogAction, "name" | "target">,
): boolean =>
  principal.guest === undefined
    ? "app" in action.target && principal.kind !== "person"
    : !principal.guest.actions.has(action.name);
