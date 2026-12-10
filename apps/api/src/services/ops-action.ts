import type { Authorizer } from "../access/authorize.js";
import { type AuditLog, AuditUnavailable } from "../audit/audit-log.js";
import type { RateLimiter } from "./rate-limit.js";
import type { OpsAction, OpsContext } from "./ops-contracts.js";
import { ServiceError, unavailable } from "./query.js";
import { appOfClient } from "../auth/client-ids.js";

export const auditTarget = (value: string) =>
  /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/.exec(
    value,
  )?.[0];

export function queueCredentialAllowed(
  principal: OpsContext["principal"],
): boolean {
  return (
    principal.via === "browser" ||
    principal.scopes?.includes("ops:write") === true
  );
}

export function createOpsAction(deps: {
  authorizer: Authorizer;
  audit: AuditLog;
  limiter: RateLimiter;
}): OpsAction {
  return async (
    context,
    action,
    resourceId,
    work,
    detail,
    resolveResourceId,
  ) => {
    let job = detail?.job;
    const record = (
      decision: "allow" | "deny",
      status: string,
      reason?: string,
    ) =>
      deps.audit.record({
        ...context,
        action: detail ? (detail.load ? "read" : "request") : action,
        resource: { kind: "ops", id: resourceId },
        decision,
        status,
        ...(job !== undefined
          ? { reason: job }
          : reason !== undefined
            ? { reason }
            : {}),
      });
    const forbidden = () =>
      new ServiceError(
        403,
        "forbidden",
        "This operation requires ops permission.",
        undefined,
        {
          field: "permission",
          value: action,
          rule: `ops/${action}${["queue", "rollback"].includes(action) ? " and a person" : ""}`,
          suggestion: "Ask an administrator for the required ops permission.",
        },
      );
    // A permitted emergency rollback stays available after other requests exhaust the allowance.
    const emergencyRollback =
      action === "rollback" &&
      job === "rollback" &&
      detail?.load === undefined &&
      queueCredentialAllowed(context.principal);
    const charge = async () => {
      let taken;
      try {
        taken = await deps.limiter.take(
          context.principal,
          detail ? "ops_request" : "query",
        );
      } catch (cause) {
        throw unavailable(cause);
      }
      if (!taken.allowed)
        throw new ServiceError(
          429,
          "rate_limited",
          "The principal's request allowance is exhausted.",
          taken.retryAfter,
          {
            field: "principal",
            value: "exhausted",
            rule: detail
              ? "Operational requests must fit their per-principal allowance of 120 per minute."
              : "Requests must fit the shared per-principal query allowance.",
            suggestion: `Retry after ${String(taken.retryAfter)} seconds.`,
          },
        );
    };
    try {
      if (!emergencyRollback) {
        await charge();
      }
      // An MCP connector and a declared app (access/apps.yml) act for a
      // person in a client of someone else's making: neither reads or runs
      // the stack's operations, whatever the person's roles.
      const delegated =
        context.principal.via === "mcp"
          ? "mcp"
          : context.principal.client_id !== null &&
              appOfClient(context.principal.client_id) !== null
            ? "app"
            : null;
      if (
        delegated !== null ||
        (["queue", "rollback"].includes(action) &&
          context.principal.kind !== "person")
      ) {
        if (emergencyRollback) await charge();
        await record("deny", "forbidden", delegated ?? "service_account");
        throw forbidden();
      }
      let allowed: boolean | undefined;
      try {
        [allowed] = await deps.authorizer.authorize(context.principal, action, [
          { kind: "ops", id: resourceId, attr: {} },
        ]);
      } catch (cause) {
        if (emergencyRollback) await charge();
        await record("deny", "unavailable", "authorizer_unavailable");
        throw unavailable(cause);
      }
      if (allowed !== true) {
        if (emergencyRollback) await charge();
        await record("deny", "forbidden", "policy");
        throw forbidden();
      }
      if (detail?.load) {
        try {
          job = (await detail.load()) ?? job;
        } catch (cause) {
          await record("allow", "unavailable");
          throw unavailable(cause);
        }
      }
      let result;
      let decided = false;
      try {
        context.validate?.();
        if (resolveResourceId) resourceId = await resolveResourceId();
        await record("allow", "decided");
        decided = true;
        result = await work((dataset, allowed, status, resource) =>
          deps.audit.record({
            ...context,
            action:
              resource?.kind === "record_type"
                ? "record_read"
                : "ops_plan_query",
            resource: { kind: resource?.kind ?? "dataset", id: dataset },
            ...(resource?.kind === "record_type" ? {} : { dataset }),
            decision: allowed ? "allow" : "deny",
            status: status ?? (allowed ? "decided" : "forbidden"),
            reason: resource?.reason ?? job ?? "ops_explain",
          }),
        );
      } catch (error) {
        if (error instanceof AuditUnavailable) throw error;
        const scopeRefused =
          error instanceof ServiceError && error.code === "ops_scope_required";
        if (emergencyRollback) {
          try {
            await charge();
          } catch (quotaError) {
            if (decided)
              await record(
                "allow",
                quotaError instanceof ServiceError ? quotaError.code : "error",
              );
            throw quotaError;
          }
        }
        if (!decided && !scopeRefused) await record("allow", "decided");
        await record(
          scopeRefused ? "deny" : "allow",
          error instanceof ServiceError ? error.code : "error",
        );
        throw error instanceof ServiceError ? error : unavailable(error);
      }
      await record("allow", "ok", auditTarget(resourceId));
      return result;
    } catch (error) {
      if (error instanceof AuditUnavailable) throw unavailable(error);
      throw error;
    }
  };
}
