import { describeError } from "./database-errors.js";
import { recordSessionEnd } from "./session-audit.js";
import { AuthorizerUnavailable } from "../access/authorize.js";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { randomUUID } from "node:crypto";
import type {
  GenericEndpointContext,
  BetterAuthPlugin,
} from "@better-auth/core";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  formCsrfMiddleware,
} from "better-auth/api";
import {
  deleteSessionCookie,
  expireCookie,
  setSessionCookie,
} from "better-auth/cookies";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthDeps } from "./auth.js";
import type { Principal } from "../access/principal.js";
import {
  accessDatabase,
  currentAccessTransaction,
} from "../access/transaction.js";
import { grantShape } from "../access/database-access.js";
import { adminTarget, mayImpersonate } from "./impersonation-target.js";

export const impersonationStartBody = z.object({ person_id: z.string() });
export const impersonationStopBody = z
  .object({ sign_out: z.boolean().optional() })
  .optional();
const contextShape = z.object({
  id: z.string(),
  actor_person_id: z.string(),
  target_person_id: z.string(),
  actor_session_id: z.string(),
  target_session_id: z.string(),
  expires_at: z.coerce.date(),
  ended_at: z.coerce.date().nullable(),
  actor_live: z.boolean(),
  target_live: z.boolean(),
  actor_email: z.string(),
  target_email: z.string(),
  actor_grant: grantShape,
  target_grant: grantShape,
});
const forbidden = () =>
  new APIError("FORBIDDEN", {
    code: "access.impersonation_read_only",
    message: "Exit impersonation before changing anything.",
  });
const principalOf = (
  id: string,
  grant: z.infer<typeof grantShape>,
  sessionId: string,
): Principal => ({
  kind: "person",
  id,
  ...grant,
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: sessionId },
});

export function loadAdminActions(projectRoot: string): string[] {
  const folder = join(projectRoot, "access/policies");
  return [
    ...new Set(
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter(
          (entry) => entry.isFile() && /\.(?:yaml|yml|json)$/.test(entry.name),
        )
        .flatMap((entry) => {
          const document = parseDocument(
            readFileSync(join(entry.parentPath, entry.name), "utf8"),
            { uniqueKeys: true },
          );
          if (document.errors.length)
            throw new Error("Cannot read admin policy actions");
          const policy = z
            .object({
              resourcePolicy: z
                .object({
                  resource: z.string(),
                  rules: z.array(z.object({ actions: z.array(z.string()) })),
                })
                .optional(),
            })
            .parse(document.toJS());
          return policy.resourcePolicy?.resource === "admin"
            ? policy.resourcePolicy.rules.flatMap((rule) => rule.actions)
            : [];
        }),
    ),
  ];
}
export function impersonationPlugin(deps: AuthDeps) {
  const database = accessDatabase(deps.pool);
  const unavailable = (cause: unknown) =>
    new APIError("SERVICE_UNAVAILABLE", {
      code: "unavailable",
      message: "Impersonation could not be recorded.",
      cause,
    });
  const refuseStart = (
    personId: string,
    sessionId: string,
    request: string,
    outcome: string,
  ) =>
    deps.pool
      .query(
        "select access_refusal($1,$2,'web',null,$3,$4,'person',$5,'impersonation_start')",
        [personId, sessionId, request, outcome, []],
      )
      .catch((cause: unknown) => {
        deps.logger.error("Impersonation refusal audit failed", {
          request_id: request,
          ...describeError(cause),
        });
        throw unavailable(cause);
      });
  async function permission(principal: Principal, target: boolean) {
    return target
      ? adminTarget(deps)(principal)
      : mayImpersonate(deps, principal);
  }
  async function originalSession(ctx: GenericEndpointContext) {
    const original = ctx.context.createAuthCookie("admin_session");
    const held = await ctx.getSignedCookie(original.name, ctx.context.secret);
    if (typeof held !== "string") return null;
    const separator = held.indexOf(":");
    if (separator < 0) return null;
    return {
      contextId: held.slice(0, separator),
      actorToken: held.slice(separator + 1),
    };
  }
  async function resolve(ctx: GenericEndpointContext) {
    const original = await originalSession(ctx);
    if (!original) return null;
    const result = await (currentAccessTransaction() ?? database)
      .execute(sql`select i.*,a.email as actor_email,t.email as target_email,
      coalesce(sa.expires_at > clock_timestamp() and not a.banned,false) as actor_live,
      coalesce(st.expires_at > clock_timestamp() and not t.banned,false) as target_live,
      public.access_person(a.id) as actor_grant,public.access_person(t.id) as target_grant
      from public.access_impersonation i join public."user" a on a.id=i.actor_person_id
      join public."user" t on t.id=i.target_person_id
      left join public.session sa on sa.id=i.actor_session_id
      left join public.session st on st.id=i.target_session_id
      where i.id::text=${original.contextId}
      order by i.started_at desc limit 1`);
    return result.rows.length ? contextShape.parse(result.rows[0]) : null;
  }
  const requestId = (ctx: GenericEndpointContext) => {
    const value = ctx.headers?.get("x-request-id");
    return z.uuid().safeParse(value).success ? String(value) : randomUUID();
  };
  const end = (id: string, reason: string, request: string) =>
    (currentAccessTransaction() ?? database).execute(
      sql`select public.impersonation_end(${id}::uuid,${reason},${request}::uuid)`,
    );
  async function readContext(ctx: GenericEndpointContext) {
    if (ctx.headers?.has("authorization")) throw new APIError("FORBIDDEN");
    const context = await resolve(ctx);
    if (!context) {
      const token = await ctx.getSignedCookie(
        ctx.context.authCookies.sessionToken.name,
        ctx.context.secret,
      );
      const session =
        typeof token === "string"
          ? await ctx.context.internalAdapter.findSession(token)
          : null;
      if (!session || session.session.expiresAt <= new Date())
        throw new APIError("UNAUTHORIZED");
      return ctx.json(null);
    }
    const actor = principalOf(
      context.actor_person_id,
      context.actor_grant,
      context.actor_session_id,
    );
    const target = principalOf(
      context.target_person_id,
      context.target_grant,
      context.target_session_id,
    );
    const expired = context.expires_at.getTime() <= Date.now();
    let valid;
    try {
      valid =
        !context.ended_at &&
        !expired &&
        context.actor_live &&
        context.target_live &&
        target.roles.length > 0;
      if (valid) {
        const [actorAllowed, targetAdmin] = await Promise.all([
          permission(actor, false),
          permission(target, true),
        ]);
        valid = actorAllowed && !targetAdmin;
      }
    } catch (error) {
      const unavailable = error instanceof AuthorizerUnavailable;
      await database.execute(
        sql`select public.impersonation_record(${context.target_session_id},${requestId(ctx)}::uuid,${JSON.stringify({ action: "browser_context", resource_kind: "operation", resource_id: "session_context", decision: "deny", status: unavailable ? "unavailable" : "error" })}::jsonb)`,
      );
      if (!unavailable) throw error;
      return ctx.json({ unavailable: true }, { status: 503 });
    }
    if (!valid) {
      await end(
        context.id,
        expired ? "timeout" : "access_revocation",
        requestId(ctx),
      );
      return ctx.json({ ended: true, id: context.id });
    }
    target.impersonation = {
      id: context.id,
      actor_person_id: actor.id,
      actor_session_id: context.actor_session_id,
      expires_at: context.expires_at.toISOString(),
    };
    return ctx.json({
      principal: target,
      actor: { id: actor.id, email: context.actor_email },
      target: { id: target.id, email: context.target_email },
      remaining_seconds: Math.max(
        0,
        Math.floor((context.expires_at.getTime() - Date.now()) / 1000),
      ),
    });
  }
  return {
    id: "read-only-impersonation",
    endpoints: {
      impersonationEntry: createAuthEndpoint(
        "/impersonation/entry",
        { method: "GET", requireHeaders: true },
        async (ctx) => {
          if (!(await originalSession(ctx))) return ctx.json(null);
          return await readContext(ctx);
        },
      ),
      impersonationStart: createAuthEndpoint(
        "/impersonation/start",
        {
          method: "POST",
          requireHeaders: true,
          use: [formCsrfMiddleware],
          body: impersonationStartBody,
        },
        async (ctx) => {
          if (ctx.headers.has("authorization")) throw new APIError("FORBIDDEN");
          const token = await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          );
          if (typeof token !== "string") throw new APIError("UNAUTHORIZED");
          const session = await ctx.context.internalAdapter.findSession(token);
          if (!session || session.session.expiresAt <= new Date())
            throw new APIError("UNAUTHORIZED");
          if (await resolve(ctx)) throw forbidden();
          try {
            const context = await database.transaction(async (transaction) => {
              await transaction.execute(sql`select public.lock_access_state()`);
              const grants = await transaction.execute(
                sql`select public.access_person(${session.user.id}) as actor_grant, public.access_person(${ctx.body.person_id}) as target_grant`,
              );
              const grant = z
                .object({ actor_grant: grantShape, target_grant: grantShape })
                .parse(grants.rows[0]);
              const actor = principalOf(
                session.user.id,
                grant.actor_grant,
                session.session.id,
              );
              if (!(await permission(actor, false))) throw forbidden();
              const target = principalOf(
                ctx.body.person_id,
                grant.target_grant,
                "",
              );
              if (!target.roles.length || (await permission(target, true)))
                throw new APIError("NOT_FOUND", {
                  code: "not_found",
                  message: "Person not found.",
                });
              const user = await ctx.context.internalAdapter.findUserById(
                target.id,
              );
              if (!user) throw new APIError("NOT_FOUND");
              const created = await ctx.context.internalAdapter.createSession(
                user.id,
                true,
                {
                  expiresAt: new Date(
                    Math.min(
                      Date.now() + 900000,
                      session.session.expiresAt.getTime(),
                    ),
                  ),
                },
                true,
              );
              const result = await transaction.execute(
                sql`select public.impersonation_start(${session.session.id},${created.id},${requestId(ctx)}::uuid) as id`,
              );
              return {
                user,
                session: created,
                id: z.object({ id: z.string() }).parse(result.rows[0]).id,
              };
            });
            const original = ctx.context.createAuthCookie("admin_session");
            await ctx.setSignedCookie(
              original.name,
              `${context.id}:${session.session.token}`,
              ctx.context.secret,
              ctx.context.authCookies.sessionToken.attributes,
            );
            await setSessionCookie(ctx, context, true);
            return await ctx.json({ started: true });
          } catch (error) {
            if (error instanceof APIError) {
              await refuseStart(
                session.user.id,
                session.session.id,
                requestId(ctx),
                String(error.status),
              );
              throw error;
            }
            deps.logger.error("Impersonation start failed", {
              request_id: requestId(ctx),
              ...describeError(error),
            });
            const transient =
              error instanceof DrizzleQueryError ||
              error instanceof AuthorizerUnavailable;
            await refuseStart(
              session.user.id,
              session.session.id,
              requestId(ctx),
              transient ? "unavailable" : "error",
            );
            if (transient) throw unavailable(error);
            throw error;
          }
        },
      ),
      impersonationContext: createAuthEndpoint(
        "/impersonation/context",
        { method: "GET", requireHeaders: true },
        readContext,
      ),
      impersonationStop: createAuthEndpoint(
        "/impersonation/stop",
        {
          method: "POST",
          requireHeaders: true,
          use: [formCsrfMiddleware],
          body: impersonationStopBody,
        },
        async (ctx) => {
          if (ctx.headers.has("authorization")) throw new APIError("FORBIDDEN");
          const result = await database.transaction(async (transaction) => {
            await transaction.execute(sql`select public.lock_access_state()`);
            const context = await resolve(ctx);
            if (!context) throw new APIError("UNAUTHORIZED");
            await end(
              context.id,
              context.expires_at.getTime() <= Date.now()
                ? "timeout"
                : ctx.body?.sign_out
                  ? "sign_out"
                  : "return",
              requestId(ctx),
            );
            const original = ctx.context.createAuthCookie("admin_session");
            const held = await originalSession(ctx);
            const session = held
              ? await ctx.context.internalAdapter.findSession(held.actorToken)
              : null;
            await transaction.execute(
              sql`delete from public.session where id=${context.target_session_id}`,
            );
            const signedOut = ctx.body?.sign_out
              ? await transaction.execute(
                  sql`delete from public.session where id=${context.actor_session_id} returning id`,
                )
              : null;
            return {
              // The admin's own session, when this ended a live one.
              signedOut:
                signedOut?.rows.length === 1 && context.actor_live
                  ? {
                      personId: context.actor_person_id,
                      sessionId: context.actor_session_id,
                    }
                  : null,
              original,
              session:
                !ctx.body?.sign_out &&
                session &&
                session.session.id === context.actor_session_id &&
                session.session.expiresAt > new Date()
                  ? session
                  : null,
            };
          });
          if (result.signedOut)
            await recordSessionEnd(
              {
                pool: deps.deadlinePool,
                audit: deps.audit,
                logger: deps.logger,
              },
              {
                ...result.signedOut,
                action: "sign_out",
                by: result.signedOut.sessionId,
                requestId: requestId(ctx),
              },
            );
          deleteSessionCookie(ctx);
          expireCookie(ctx, result.original);
          if (result.session) await setSessionCookie(ctx, result.session);
          return ctx.json({
            return_to: result.session ? "/" : "/sign-in",
          });
        },
      ),
    },
    hooks: {
      before: [
        {
          // Body validation precedes the endpoint, so refuse a bearer here.
          matcher: (context) =>
            (context.path ?? "").startsWith("/impersonation/"),
          handler: createAuthMiddleware((context) => {
            if (context.headers?.has("authorization"))
              throw new APIError("FORBIDDEN");
            return Promise.resolve();
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
