import type { AccessResource } from "./authorize.js";
import { actionResource, type CatalogAction } from "./page-catalog.js";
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

/** Whoever may run the action gets a yes to each of these. */
export function runResources(action: CatalogAction): AccessResource[] {
  const { target } = action;
  if (!("app" in target)) return [actionResource(action)];
  const { app, permission, roles, sensitive, policy } = target;
  // An operation's permission writes; the catalog does not load otherwise.
  return permissionResources(app, permission, {
    roles,
    sensitive,
    writes: true,
    policy,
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
