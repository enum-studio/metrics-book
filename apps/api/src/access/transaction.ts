import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import { impersonationSessionAllowed } from "../auth/impersonation-session.js";
import { z } from "zod";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { APIError } from "better-auth/api";
import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { BetterAuthOptions } from "@better-auth/core";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { pgTable } from "drizzle-orm/pg-core";
import * as schema from "../db/auth-schema.js";

type Database = NodePgDatabase;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Scope = {
  transaction: Transaction;
  after: { work: () => Promise<void>; onRollback: boolean }[];
};
const transactions = new AsyncLocalStorage<Scope>();

export function currentAccessTransaction(): Transaction | undefined {
  return transactions.getStore()?.transaction;
}

export async function afterAccessTransaction(
  work: () => Promise<void>,
  options: { onRollback: boolean },
): Promise<void> {
  const current = transactions.getStore();
  if (current) current.after.push({ work, onRollback: options.onRollback });
  else await work();
}

export function accessDatabase(pool: Pool): Database {
  const database = drizzle({ client: pool });
  const transaction = database.transaction.bind(database);
  database.transaction = async (work, config) => {
    const current = transactions.getStore();
    // Admission hooks and nested adapters must not wait for their own lock
    // through a second pool connection.
    if (current) return work(current.transaction);
    const after: Scope["after"] = [];
    let committed = false;
    try {
      const result = await transaction(
        (bound) =>
          transactions.run({ transaction: bound, after }, () => work(bound)),
        config,
      );
      committed = true;
      return result;
    } finally {
      // Refusal evidence survives rollback, without retaining identity locks
      // while a separate audit connection waits. Successful events require commit.
      for (const hook of after)
        if (committed || hook.onRollback) await hook.work();
    }
  };
  return database;
}

const insertSchema = {
  ...schema,
  // Drizzle includes even DEFAULT columns in INSERT. A narrower table shape
  // lets Better Auth create identities without a suspension-column grant.
  user: pgTable("user", schema.userIdentityColumns),
  session: pgTable("session", schema.sessionIdentityColumns),
};

export function accessAdapter(pool: Pool) {
  const database = accessDatabase(pool);
  return (options: BetterAuthOptions): DBAdapter => {
    const bind = (connection: Database | Transaction): DBAdapter => {
      const reader = drizzleAdapter(connection, {
        provider: "pg",
        schema,
        transaction: true,
      })(options);
      const writer = drizzleAdapter(connection, {
        provider: "pg",
        schema: insertSchema,
        transaction: true,
      })(options);
      const findOne = reader.findOne.bind(reader);
      reader.findOne = async <T>(
        arguments_: Parameters<DBAdapter["findOne"]>[0],
      ): Promise<T | null> => {
        const found = await findOne<T>(arguments_);
        if (arguments_.model === "session" && found !== null) {
          const session = z
            .object({ id: z.string(), impersonatedBy: z.string().nullish() })
            .parse(found);
          if (
            session.impersonatedBy &&
            !impersonationSessionAllowed(session.id)
          )
            return null;
        }
        return found;
      };
      const create = reader.create.bind(reader);
      reader.create = async <
        T extends Record<string, unknown>,
        R = T,
      >(arguments_: {
        model: string;
        data: Omit<T, "id">;
        select?: string[];
        forceAllowId?: boolean;
      }): Promise<R> => {
        const fromEndpoint = tryGetCurrentAuthEndpointContext() != null;
        const proved =
          arguments_.model === "user" &&
          (arguments_.data.emailVerifiedAtSignIn === true ||
            arguments_.data.domainVerified === true ||
            (Array.isArray(arguments_.data.groups) &&
              arguments_.data.groups.length > 0));
        if (
          arguments_.model === "session" ||
          (arguments_.model === "user" && (fromEndpoint || proved))
        )
          return database.transaction(async (bound) => {
            await bound.execute(sql`select public.lock_access_state()`);
            const admit = async (personId: unknown) => {
              const result = await bound
                .execute(
                  sql`select public.access_admit_person(${personId}) as admitted`,
                )
                .catch((error: unknown) => {
                  if (
                    error instanceof DrizzleQueryError &&
                    error.cause instanceof Error &&
                    "code" in error.cause &&
                    typeof error.cause.code === "string" &&
                    error.cause.code.startsWith("23")
                  )
                    throw error;
                  if (error instanceof DrizzleQueryError)
                    throw new APIError("SERVICE_UNAVAILABLE", {
                      code: "unavailable",
                      message:
                        "Access admission could not be recorded. Try again.",
                    });
                  throw error;
                });
              if (
                !z.object({ admitted: z.boolean() }).parse(result.rows[0])
                  .admitted
              )
                throw new APIError("FORBIDDEN", {
                  code: "access_denied",
                  message: "No current assignment admits this person.",
                });
            };
            if (arguments_.model === "session")
              await admit(arguments_.data.userId);
            const created = await drizzleAdapter(bound, {
              provider: "pg",
              schema: insertSchema,
              transaction: true,
            })(options).create<T, R>(arguments_);
            if (arguments_.model === "user")
              await admit(z.object({ id: z.string() }).parse(created).id);
            return created;
          });
        return arguments_.model === "user"
          ? writer.create<T, R>(arguments_)
          : create(arguments_);
      };
      reader.transaction = (work) =>
        database.transaction((transaction) => work(bind(transaction)));
      return reader;
    };
    return new Proxy(bind(database), {
      get(target, property) {
        const current = currentAccessTransaction();
        // OAuth extensions also call the root adapter from inside a transaction.
        // They must use that connection rather than wait on their own person lock.
        const value: unknown = Reflect.get(
          current ? bind(current) : target,
          property,
        );
        return value;
      },
    });
  };
}
