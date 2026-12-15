import type { Principal } from "../access/principal.js";
import type { OpsCheck, OpsItem } from "./ops-contracts.js";
import type { Secrets } from "./secrets.js";

/**
 * The code both checks carry. A report can be forged (S5 of
 * docs/specs/2026-12-15-secrets-screen.md), so they are for people to look at:
 * `mb ops doctor` prints them and leaves them out of its exit code, and
 * `mb verify`, metrics and alerts never read them.
 */
const CODE = "secret_report";
const LOGS =
  "On the server, the api and jobs containers' `docker logs` say why they have not reported.";

/**
 * The secrets part of the doctor's report: how many required secrets are
 * missing, how many are due for rotation and when each container reported,
 * counted by the service behind the Secrets page. No name, area, position or
 * hint. An anonymous visitor and someone viewing as another person get none.
 */
export async function secretObservations(
  principal: Principal,
  secrets: Pick<Secrets, "counts"> | undefined,
): Promise<{ items: OpsItem[]; checks: OpsCheck[] }> {
  if (principal.kind === "anonymous" || principal.impersonation)
    return { items: [], checks: [] };
  // Unreadable is a check that does not pass, never a failed report.
  const counts = await secrets?.counts().catch(() => undefined);
  const containers = (counts?.containers ?? []).map((each) => ({
    ...each,
    evidence:
      each.reported_at === null
        ? ("missing" as const)
        : each.stale || each.other_version
          ? ("stale" as const)
          : ("measured" as const),
  }));
  const evidence =
    counts === undefined ||
    containers.some((each) => each.evidence === "missing")
      ? "missing"
      : containers.some((each) => each.evidence === "stale")
        ? "stale"
        : "measured";
  const check = (
    field: string,
    value: number | undefined,
    rule: string,
  ): OpsCheck => ({
    code: CODE,
    field,
    value: evidence === "missing" ? null : (value ?? null),
    rule,
    passed: evidence === "measured" && value === 0,
    suggestion: evidence === "measured" ? "mb secrets check" : LOGS,
    evidence,
  });
  return {
    items: containers.map((each) => ({
      kind: CODE,
      name: each.container,
      values: { reported_at: each.reported_at, status: each.evidence },
    })),
    checks: [
      check(
        "secret_manifest",
        counts?.summary.missing,
        "api and jobs must each have every required secret of theirs, as they reported within the last 3 hours.",
      ),
      check(
        "secret_rotation",
        counts?.summary.due,
        "No secret may be past its rotation date, or within 14 days of it.",
      ),
    ],
  };
}
