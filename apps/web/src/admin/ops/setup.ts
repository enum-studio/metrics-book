import type { api, MethodResponse } from "../../api/client";

type Report = MethodResponse<typeof api, "get", "/api/v1/ops/doctor">;

/** Where a newly deployed version stands, until its first chain has passed. */
export type Setup = {
  status:
    "queued" | "running" | "starting" | "overdue" | "not_started" | "failed";
  job: string | null;
  since: string;
  error: string | null;
  step: string | null;
  /** The failing checks that only wait for the version's first jobs. */
  checks: ReadonlySet<string>;
};
const STATUSES = [
  "queued",
  "running",
  "starting",
  "overdue",
  "not_started",
  "failed",
];
const text = (value: unknown) => (typeof value === "string" ? value : null);

export function setupOf(items: Report["items"]): Setup | undefined {
  const values = items.find((item) => item.kind === "version_setup")?.values;
  const status = STATUSES.find((name) => name === values?.status);
  const since = text(values?.since);
  // A state this page does not know leaves every check its own warning.
  if (!values || !status || since === null) return undefined;
  return {
    status: status as Setup["status"],
    job: text(values.job),
    since,
    error: text(values.error),
    step: text(values.step),
    checks: new Set(text(values.checks)?.split(",")),
  };
}

/** Its jobs are on their way and none failed: nobody needs to act. */
export const settingUp = (setup: Setup | undefined) =>
  setup !== undefined &&
  ["queued", "running", "starting"].includes(setup.status);

/**
 * Its jobs start and end on their own, so an open page follows them, also
 * from a warning: the job that clears it may already be running.
 */
export const followEvery = (report: Pick<Report, "items"> | undefined) =>
  setupOf(report?.items ?? []) ? 15_000 : false;
