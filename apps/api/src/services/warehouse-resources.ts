import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import {
  projectFileValidator,
  readAccessFile,
} from "../access/project-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import { requireOAuthGrant } from "./admin-action.js";
import { ServiceError, unavailable } from "./query.js";
import {
  maximumResourceUnits,
  resourceDefaults,
  resourceLimits,
  resourceUnits,
  resourceWarehouses,
  warehouseResourceMetadata,
  type ResourceWarehouse,
} from "./warehouse-resource-metadata.js";

const PROJECT_WAREHOUSE = projectFileValidator<{
  warehouse: { type: ResourceWarehouse };
}>({
  type: "object",
  required: ["warehouse"],
  properties: {
    warehouse: {
      type: "object",
      required: ["type"],
      properties: { type: { enum: resourceWarehouses } },
    },
  },
});

export function resourceWarehouse(projectRoot: string): ResourceWarehouse {
  return readAccessFile(projectRoot, "stack.yml", PROJECT_WAREHOUSE).warehouse
    .type;
}

const limit = z.int().min(0).max(maximumResourceUnits);
const bounded = ({ min, max }: { min: number; max: number }) =>
  z.int().min(min).max(max);
export const warehousePolicyInput = z
  .strictObject({
    profile_memory_mib: bounded(resourceLimits.profile_memory_mib),
    profile_timeout_seconds: bounded(resourceLimits.profile_timeout_seconds),
    profile_threads: bounded(resourceLimits.profile_threads),
    profile_max_bytes: limit,
    overall_daily_limit: limit,
    profile_daily_limit: limit,
    soft_percent: bounded(resourceLimits.soft_percent),
  })
  .meta({ id: "WarehouseResourcePolicy" });
export const warehouseResourcesShape = z
  .object({
    warehouse: z
      .enum(resourceWarehouses)
      .meta({ id: "WarehouseResourceProvider" }),
    configured: z.boolean(),
    revision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
    policy: warehousePolicyInput,
    usage: z.object({
      overall: z.number().nonnegative(),
      profiling: limit,
      overall_exact: z.string().optional(),
    }),
    unit: z.enum(resourceUnits),
  })
  .meta({ id: "WarehouseResources" });

type Policy = z.infer<typeof warehousePolicyInput>;
type Action =
  | "get_warehouse_resources"
  | "set_warehouse_resources"
  | "reset_warehouse_resources";

const READ = `select case when p.configured then to_jsonb(p)-array['warehouse','configured','revision'] end as policy,
  coalesce(p.revision,0)::text as revision,
  coalesce(u.overall,0)::text as overall, coalesce(u.profiling,0)::text as profiling
  from (select $1::text as warehouse) settings
  left join warehouse_resource_policy p using (warehouse)
  left join warehouse_resource_usage u on u.warehouse=settings.warehouse
  and u.day=(clock_timestamp() at time zone 'UTC')::date`;

function forbidden() {
  return new ServiceError(
    403,
    "warehouse_resources.admin_required",
    "An administrator must sign in to manage warehouse resources.",
  );
}

function invalidPolicy(field: string, message: string) {
  return new ServiceError(400, "invalid_body", message, undefined, {
    field,
    rule: message,
    suggestion:
      "Read the current warehouse resource policy and submit the supported limits.",
  });
}

type Dependencies = {
  warehouse: ResourceWarehouse;
  pool: Pool;
  authorizer: Authorizer;
  audit: AuditLog;
  baseUrl: URL;
};

export function createWarehouseResources({
  warehouse,
  pool,
  authorizer,
  audit,
  baseUrl,
}: Dependencies) {
  const metadata = warehouseResourceMetadata(warehouse);
  const resource = { kind: "admin" as const, id: "warehouse_resources" };
  const record = (
    principal: Principal,
    requestId: string,
    action: Action,
    decision: "allow" | "deny",
    reason?: string,
  ) =>
    audit
      .record({
        principal,
        requestId,
        action,
        resource,
        decision,
        status: decision === "allow" ? "ok" : "forbidden",
        ...(reason === undefined ? {} : { reason }),
      })
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });

  async function permit(
    principal: Principal,
    requestId: string,
    action: Action,
  ) {
    const write = action !== "get_warehouse_resources";
    const connection = principal.connection;
    const session =
      connection?.kind === "session" && principal.via === "browser"
        ? { id: connection.id, channel: "web" }
        : connection?.kind === "oauth" && principal.via === "api"
          ? { id: connection.sessionId, channel: "cli" }
          : null;
    try {
      if (
        principal.kind !== "person" ||
        principal.impersonation ||
        session === null ||
        !principal.roles.includes("admin")
      )
        throw forbidden();
      requireOAuthGrant(principal, forbidden, {
        write,
        baseUrl,
        scope: "access:write",
      });
      if (
        connection?.kind === "oauth" &&
        !write &&
        !principal.scopes?.includes("metrics:read") &&
        !principal.scopes?.includes("access:write")
      )
        throw forbidden();
      const [allowed] = await authorizer.authorize(
        principal,
        write ? "manage_access" : "read_access",
        [{ ...resource, id: "access", attr: {} }],
      );
      if (!allowed) throw forbidden();
    } catch (error) {
      await record(
        principal,
        requestId,
        action,
        "deny",
        error instanceof ServiceError ? error.code : "authorizer_unavailable",
      );
      throw error instanceof ServiceError ? error : unavailable(error);
    }
    return session;
  }

  const read = async (db: Pool | PoolClient = pool) => {
    try {
      const row = (
        await db.query<{
          policy: unknown;
          revision: string;
          overall: string;
          profiling: string;
        }>(READ, [warehouse])
      ).rows[0];
      if (row === undefined)
        throw new Error("Missing warehouse resource policy read");
      return warehouseResourcesShape.parse({
        warehouse,
        configured: row.policy !== null,
        revision: row.revision,
        policy: row.policy ?? {
          ...resourceDefaults,
          profile_timeout_seconds: metadata.profile_timeout_default_seconds,
        },
        usage: {
          overall: Number(row.overall),
          profiling: Number(row.profiling),
          ...(!Number.isSafeInteger(Number(row.overall)) && {
            overall_exact: row.overall,
          }),
        },
        unit: metadata.unit,
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  };

  async function apply(
    principal: Principal,
    requestId: string,
    action: Action,
    expected: unknown,
    body: unknown,
  ) {
    const session = await permit(principal, requestId, action);
    if (!metadata.policy_supported)
      throw new ServiceError(
        409,
        "warehouse_resources.unsupported",
        "This warehouse has no resource controls.",
      );
    if (
      typeof expected !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/u.test(expected) ||
      BigInt(expected) > 9223372036854775807n
    )
      throw new ServiceError(
        400,
        "invalid_body",
        "Supply the current warehouse resource revision.",
        undefined,
        {
          field: "expected_revision",
          suggestion:
            "Read the warehouse resource policy before making a change.",
        },
      );
    let input: Policy | null = null;
    if (action === "set_warehouse_resources") {
      const parsed = warehousePolicyInput.safeParse(body);
      if (!parsed.success)
        throw invalidPolicy(
          parsed.error.issues[0]?.path.join(".") || "policy",
          "Supply the limits as whole numbers within the supported range.",
        );
      input = parsed.data;
      if (input.profile_daily_limit > input.overall_daily_limit)
        throw invalidPolicy(
          "profile_daily_limit",
          "The profiling allowance must fit inside the overall allowance.",
        );
      const maximumTimeout = metadata.profile_timeout_max_seconds;
      if (
        maximumTimeout !== null &&
        input.profile_timeout_seconds > maximumTimeout
      )
        throw invalidPolicy(
          "profile_timeout_seconds",
          `${metadata.name} profiling can run for at most ${String(maximumTimeout)} seconds.`,
        );
    }
    const client = await pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    let discard = false;
    try {
      await client.query("begin");
      await client.query(
        "select public.warehouse_resource_apply($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          principal.id,
          session.id,
          session.channel,
          principal.client_id,
          requestId,
          warehouse,
          expected,
          input === null ? null : JSON.stringify(input),
        ],
      );
      const saved = await read(client);
      await client.query("commit");
      return saved;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch (cause) {
        discard = true;
        throw unavailable(cause);
      }
      if (
        error instanceof Error &&
        "constraint" in error &&
        error.constraint === "warehouse_resource_person_check"
      )
        throw forbidden();
      if (
        error instanceof Error &&
        "constraint" in error &&
        error.constraint === "warehouse_resource_revision_check"
      )
        throw new ServiceError(
          409,
          "warehouse_resources.changed",
          "The warehouse resource policy changed while you were editing it.",
          undefined,
          {
            field: "expected_revision",
            suggestion:
              "Reload Warehouse resources and review the changes before saving again.",
          },
        );
      throw error instanceof ServiceError ? error : unavailable(error);
    } finally {
      client.release(discard);
    }
  }

  return {
    async get(principal: Principal, requestId: string) {
      await permit(principal, requestId, "get_warehouse_resources");
      const resources = await read();
      await record(principal, requestId, "get_warehouse_resources", "allow");
      return resources;
    },
    set: (
      principal: Principal,
      requestId: string,
      body: unknown,
      expected: unknown,
    ) => apply(principal, requestId, "set_warehouse_resources", expected, body),
    reset: (principal: Principal, requestId: string, expected: unknown) =>
      apply(principal, requestId, "reset_warehouse_resources", expected, null),
  };
}

export type WarehouseResources = ReturnType<typeof createWarehouseResources>;
