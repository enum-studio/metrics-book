import { setTimeout as pause } from "node:timers/promises";
import {
  type AccessResource,
  type Authorizer,
  AuthorizerUnavailable,
} from "./authorize.js";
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

/** Under the api's health check, which gives a start about a minute. */
const ANSWER_WAIT_MS = 20_000;
const ASK_AGAIN_MS = 500;

async function answered(
  authorizer: Authorizer,
  principal: Principal,
  until: number,
  waiting: () => void,
): Promise<boolean[]> {
  for (;;) {
    try {
      return await authorizer.authorize(
        principal,
        { dataset: ["describe", "query"] },
        [PROBE_DATASET],
      );
    } catch (error) {
      if (
        !(error instanceof AuthorizerUnavailable) ||
        performance.now() + ASK_AGAIN_MS >= until
      )
        throw error;
    }
    waiting();
    await pause(ASK_AGAIN_MS);
  }
}

/**
 * Asks Cerbos, at start, to decide a synthetic restricted dataset for viewer
 * and, when anonymous access is on, for the anonymous roles. Throws
 * PoliciesOutdated unless both are denied, so an api image and an older Cerbos
 * image cannot open a restricted domain together. A Cerbos that cannot decide
 * yet, on a host busy with the start, is asked again for ANSWER_WAIT_MS, and
 * `waiting` is called before each time, so the log can say so. After
 * that AuthorizerUnavailable stops the start too: the api never starts without
 * both answers.
 */
export async function assertRestrictedClosed(
  authorizer: Authorizer,
  anonymousRoles: readonly string[] | null,
  waiting: () => void,
  waitMs = ANSWER_WAIT_MS,
): Promise<void> {
  const until = performance.now() + waitMs;
  for (const principal of principals(anonymousRoles)) {
    const [allowed] = await answered(authorizer, principal, until, waiting);
    if (allowed !== false)
      throw new PoliciesOutdated(
        principal.kind === "anonymous"
          ? `the anonymous roles (${principal.roles.join(", ")})`
          : "viewer",
      );
  }
}
