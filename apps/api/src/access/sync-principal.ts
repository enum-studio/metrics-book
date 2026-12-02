import type { Principal } from "./principal.js";
import type { ProjectAccess } from "./project-access.js";

/** Roles that mean a person's, the scheduler's or an agent's authority, not a dedicated export account. */
const REFUSED_ROLES = new Set(["admin", "agent_readonly"]);

/**
 * A sync's account as the deployed access/service_accounts.yml declares it.
 * The name comes from the image's sync catalog; no request, role list,
 * requested_by text or scheduler name reaches this resolution.
 */
export function resolveSyncPrincipal(
  access: ProjectAccess,
  name: string,
): Principal | null {
  const declared = access.serviceAccounts.get(name);
  if (
    declared?.name !== name ||
    declared.roles.length === 0 ||
    declared.roles.some((role) => REFUSED_ROLES.has(role))
  )
    return null;
  return {
    kind: "service_account",
    id: name,
    roles: [...declared.roles],
    attributes: { ...declared.attributes },
    via: "api",
    client_id: null,
  };
}
