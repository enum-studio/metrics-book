import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";

/**
 * Who may impersonate, and whom nobody may. The start and every later request
 * of an impersonation (impersonation.ts) and the people list's `impersonate`
 * answer ask these same two questions, so the list never offers a person by a
 * rule of its own. The start alone decides: a list is only as fresh as its read.
 */
export type ImpersonationRules = {
  authorizer: Authorizer;
  /** Admin actions the project's own policies add to the core's. */
  adminActions?: () => readonly string[];
};

const ADMIN_ACTIONS = [
  "manage_credentials",
  "revoke_connection",
  "read_audit",
  "test_alerts",
  "read_access",
  "manage_access",
  "impersonate",
];

/** Whether the policies let this person impersonate at all. */
export async function mayImpersonate(
  { authorizer }: ImpersonationRules,
  actor: Principal,
): Promise<boolean> {
  const [allowed] = await authorizer.authorize(
    actor,
    { admin: ["impersonate"] },
    [{ kind: "admin", id: "access", attr: {} }],
  );
  return allowed === true;
}

/**
 * A question that tells whether a person holds any admin action, whom nobody
 * may impersonate. The project's policies are read once, when it is made.
 */
export function adminTarget({ authorizer, adminActions }: ImpersonationRules) {
  const actions = [...new Set([...ADMIN_ACTIONS, ...(adminActions?.() ?? [])])];
  return (target: Principal): Promise<boolean> =>
    authorizer.hasAdminPermission(target, actions);
}
