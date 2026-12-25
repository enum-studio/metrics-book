import type { AccessResource, Authorizer } from "./authorize.js";
import type { Principal } from "./principal.js";

/**
 * A dataset in a restricted domain no project declares, shaped as the catalog
 * sends a real one: its `domain:` tag, its domain, `restricted` and `declared`.
 * No role `<domain>_viewer` exists for it, so the current policies deny it to
 * everyone but admin.
 */
export const PROBE_DOMAIN = "mb_start_probe";
export const PROBE_DATASET: AccessResource = {
  kind: "dataset",
  id: "mb_start_probe",
  attr: {
    tags: [`domain:${PROBE_DOMAIN}`],
    template: null,
    domain: PROBE_DOMAIN,
    restricted: true,
    declared: true,
  },
};

/** Who must never read a restricted domain's dataset by default. */
function principals(anonymousRoles: readonly string[] | null): Principal[] {
  const base = {
    attributes: {},
    via: "api",
    client_id: null,
    nobody_calls: true,
  } as const;
  return [
    { ...base, kind: "person", id: "mb-start-probe", roles: ["viewer"] },
    ...(anonymousRoles === null
      ? []
      : [
          {
            ...base,
            kind: "anonymous" as const,
            id: "anonymous",
            roles: [...anonymousRoles],
          },
        ]),
  ];
}

export class PoliciesOutdated extends Error {
  readonly code = "domains.policies_outdated";
  constructor(who: string) {
    super(
      `domains.policies_outdated: Cerbos lets ${who} read a dataset in a restricted domain, so the Cerbos image serves policies older than this api or a project rule opens every restricted domain; build and deploy the api and Cerbos images from the same commit with mb build, and run mb check on access/policies; refusing to start`,
    );
    this.name = "PoliciesOutdated";
  }
}

/**
 * Asks Cerbos, at start, to decide a synthetic restricted dataset for viewer
 * and, when anonymous access is on, for the anonymous roles. Throws
 * PoliciesOutdated unless both are denied, so an api image and an older Cerbos
 * image cannot open a restricted domain together. Cerbos that cannot decide
 * throws AuthorizerUnavailable, which stops the start too.
 */
export async function assertRestrictedClosed(
  authorizer: Authorizer,
  anonymousRoles: readonly string[] | null,
): Promise<void> {
  for (const principal of principals(anonymousRoles)) {
    const [allowed] = await authorizer.authorize(
      principal,
      { dataset: ["describe", "query"] },
      [PROBE_DATASET],
    );
    if (allowed !== false)
      throw new PoliciesOutdated(
        principal.kind === "anonymous"
          ? `the anonymous roles (${principal.roles.join(", ")})`
          : "viewer",
      );
  }
}
