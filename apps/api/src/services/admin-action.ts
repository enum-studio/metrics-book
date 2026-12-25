import { requireSession } from "./preferences.js";
import type { Authorizer } from "../access/authorize.js";
import { type Principal, viaMbCli } from "../access/principal.js";
import { type AuditLog, AuditUnavailable } from "../audit/audit-log.js";
import { ServiceError, unavailable } from "./query.js";

export function requireOAuthGrant(
  principal: Principal,
  refusePerson: () => ServiceError,
  {
    write = true,
    curation = false,
    baseUrl,
    area,
    scope,
  }: {
    write?: boolean;
    curation?: boolean;
    /** Named in the refusal of a write. */
    baseUrl?: URL;
    area?: "access" | "curation" | "owners" | "titles" | "Ask AI limit";
    /** The one restricted scope this action's change needs; no scope stands for another. */
    scope: "access:write" | "limits:write";
  },
): void {
  const connection = principal.connection;
  if (connection?.kind !== "oauth") return;
  if (!viaMbCli(principal)) throw refusePerson();
  const label = area ?? (curation ? "curation" : "access");
  if (
    write &&
    (!principal.scopes?.includes(scope) ||
      (curation && connection.expiresAt <= Date.now()))
  )
    throw new ServiceError(
      403,
      "access.scope_required",
      `${label.charAt(0).toUpperCase()}${label.slice(1)} changes require ${scope}.`,
      undefined,
      {
        field: "scope",
        value: principal.scopes?.join(" ") ?? "",
        rule: `${label} changes require ${scope}`,
        suggestion: `mb login --scopes ${scope}${baseUrl ? ` --url ${baseUrl.origin}` : ""}`,
      },
    );
  if (
    (curation && !principal.scopes?.includes("metrics:read")) ||
    connection.expiresAt <= Date.now() ||
    ((!curation || write) &&
      connection.expiresAt - connection.issuedAt > 3600000)
  )
    throw refusePerson();
}

export type AdminAction<T> = {
  principal: Principal;
  requestId: string;
  /** What the audit rows call the action. */
  action: string;
  /** The action asked of Cerbos on the `admin` resource (the admin policy). */
  permission:
    "manage_credentials" | "revoke_connection" | "read_access" | "read_audit";
  /** What the audit rows say the action is about. */
  resourceId: string;
  /** What a refusal tells the caller to do next. */
  forbidden: string;
  /** Names the target for the decision row, before the work; runs only for an allowed request. */
  detail: () => Promise<string | undefined>;
  work: () => Promise<T>;
  /** The result row's reason. */
  reasonOf: (done: T) => string;
};

/** A request the audit log cannot record is not served: it is unavailable. */
export async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AuditUnavailable) throw unavailable(error);
    throw error;
  }
}

export type AdminActions = <T>(action: AdminAction<T>) => Promise<T>;

/**
 * The one way an admin route acts. Only a person does: a service account never
 * manages credentials, revokes a connection or reads the audit log, whatever
 * roles it holds (rule 14: no agent credential can write). It asks Cerbos
 * first and writes the decision row before the work, then the result row as
 * the query service does. Callers wrap it in `guarded`, so a request the
 * audit log cannot record is not served. A refusal is the same 403 for a service account and for a person the
 * policy refuses, and is given before the target is looked up.
 */
export function createAdminActions(deps: {
  authorizer: Authorizer;
  audit: AuditLog;
  baseUrl: URL;
}): AdminActions {
  const { authorizer, audit } = deps;
  return async function act<T>(a: AdminAction<T>): Promise<T> {
    const { principal, requestId, action, permission } = a;
    const resource = { kind: "admin" as const, id: a.resourceId };
    const record = (
      decision: "allow" | "deny",
      status: string,
      reason?: string,
    ) =>
      audit.record({
        principal,
        requestId,
        action,
        resource,
        decision,
        status,
        ...(reason !== undefined && { reason }),
      });
    const forbidden = () =>
      new ServiceError(403, "forbidden", a.forbidden, undefined, {
        field: "permission",
        value: permission,
        rule: `admin/${permission} and a person`,
        suggestion: "Ask an administrator for the required permission.",
      });
    if (principal.kind !== "person") {
      await record("deny", "forbidden", "service_account");
      throw forbidden();
    }
    // Every admin action takes a browser session or mb's own token. Reading
    // access or the audit log needs no write grant, but no other client's token reads
    // it either: not a connector's, not a declared app's.
    try {
      requireOAuthGrant(principal, forbidden, {
        baseUrl: deps.baseUrl,
        write: permission !== "read_audit" && permission !== "read_access",
        scope: "access:write",
      });
    } catch (error) {
      await record(
        "deny",
        error instanceof ServiceError ? error.code : "forbidden",
      );
      throw error;
    }
    let allowed: boolean | undefined;
    try {
      [allowed] = await authorizer.authorize(principal, permission, [
        { ...resource, attr: {} },
      ]);
    } catch (cause) {
      await record("deny", "unavailable", "authorizer_unavailable");
      throw unavailable(cause);
    }
    if (allowed !== true) {
      await record("deny", "forbidden", "policy");
      throw forbidden();
    }
    await record("allow", "decided", await a.detail());
    let done: T;
    try {
      done = await a.work();
    } catch (error) {
      await record(
        "allow",
        error instanceof ServiceError ? error.code : "error",
      );
      throw error instanceof ServiceError ? error : unavailable(error);
    }
    await record("allow", "ok", a.reasonOf(done));
    return done;
  };
}

/** Own credentials need a browser session and audit, independent of project policies. */
export function createOwnActions(audit: AuditLog): AdminActions {
  return async (a) => {
    const record = (
      decision: "allow" | "deny",
      status: string,
      reason?: string,
    ) =>
      audit.record({
        principal: a.principal,
        requestId: a.requestId,
        action: a.action,
        resource: { kind: "person", id: a.principal.id },
        decision,
        status,
        ...(reason === undefined ? {} : { reason }),
      });
    try {
      requireSession(
        a.principal,
        "Use your own signed-in browser session to manage your connections.",
      );
    } catch (error) {
      await record("deny", "forbidden", "session_required");
      throw error;
    }
    await record("allow", "decided", "own_session");
    let done;
    try {
      done = await a.work();
    } catch (error) {
      await record(
        "allow",
        error instanceof ServiceError ? error.code : "error",
        // What it was about: the resource of these rows is the person.
        await a.detail(),
      );
      throw error instanceof ServiceError ? error : unavailable(error);
    }
    await record("allow", "ok", a.reasonOf(done));
    return done;
  };
}
