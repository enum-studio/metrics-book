import type { Principal } from "../access/principal.js";

export type OpsScalar = string | number | boolean | null;
export type OpsItem = {
  kind: string;
  name: string;
  values: Record<string, OpsScalar>;
};
export type OpsCheck = {
  code: string;
  field: string;
  value: OpsScalar;
  rule: string;
  passed: boolean;
  suggestion: string;
  evidence: "measured" | "no_evidence" | "missing" | "stale" | "failed";
};
export type OpsReport = {
  as_of: string;
  git_sha: string;
  items: OpsItem[];
  checks: OpsCheck[];
  next_cursor: string | null;
};
export type OpsRunReport = OpsReport & { started_at: string };
/** Who the credential is: the one thing an API key cannot ask get_me. */
export type OpsWhoami = {
  id: string;
  kind: Principal["kind"];
  roles: string[];
};
export type OpsRequest = {
  request_id: string;
  run_id: string | null;
  status: "queued" | "running" | "passed" | "failed" | "skipped";
  result: OpsReport | null;
};
export type OpsJob =
  "ops_explain" | "ops_disk" | "bench" | "rollback" | "restore_test";
export type OpsQuery = Map<string, string[]>;
export type OpsContext = {
  principal: Principal;
  requestId: string;
  validate?: () => void;
};
export type OpsAction = <T>(
  context: OpsContext,
  action: "read" | "queue" | "rollback" | "run",
  resourceId: string,
  work: (
    recordDataset: (
      dataset: string,
      allowed: boolean,
      status?: "unavailable",
      resource?: { kind: "dataset" | "record_type"; reason: string },
    ) => Promise<void>,
  ) => Promise<T>,
  detail?: {
    job: string;
    load?: () => Promise<string | undefined>;
    /** Counted here instead of with the other operational requests. */
    bucket?: "chain_start";
    /** What the person confirmed, kept with the decision. */
    confirmed?: { replaces?: string; rollback_run?: string };
  },
  resolveResourceId?: () => Promise<string>,
) => Promise<T>;
