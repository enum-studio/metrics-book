import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import {
  type CatalogRecordType,
  type PageCatalog,
  loadPageCatalog,
} from "../access/page-catalog.js";
import { CLI_CLIENT_ID } from "../auth/client-ids.js";
import { describeError } from "../auth/database-errors.js";
import {
  readConnectionOrigins,
  readDatabaseUrl,
  readProjectRoot,
} from "../config.js";
import { deployedConnections } from "../access/connection-origins.js";
import { createLogger, type Logger } from "../log.js";
import { loadAnonymous } from "../access/anonymous.js";
import {
  deliveryConfiguration,
  guestBindings,
} from "./delivery-configuration.js";
import type { DeliveryConfiguration } from "../services/delivery-configuration.js";

// src/db and dist/db sit at the same depth, so this finds apps/api/drizzle
// from the sources and from the built image alike.
const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

// Two api replicas starting together would both migrate. The second waits
// here until the first has finished, then finds nothing left to apply.
const MIGRATION_LOCK = "metrics_book.migrate";

async function withMigrationLock(
  migratorUrl: string,
  work: (client: pg.Client) => Promise<void>,
): Promise<void> {
  const client = new pg.Client({ connectionString: migratorUrl });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext($1))", [
      MIGRATION_LOCK,
    ]);
    await work(client);
  } finally {
    // Ending the session releases the advisory lock with it.
    await client.end();
  }
}

/** Applies every migration the database has not recorded, connected as the migrator. */
export async function migrateDatabase(migratorUrl: string): Promise<void> {
  await withMigrationLock(migratorUrl, async (client) => {
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
  });
}

/** Days a registration waits for somebody to allow it. */
const UNUSED_CLIENT_DAYS = 30;
/** The most one start removes; the next start goes on. */
const UNUSED_CLIENTS_AT_ONCE = 10_000;
/** A client that registered itself long ago and that nobody has used. */
const UNUSED = `greatest(c.created_at, c.updated_at) < now() - make_interval(days => ${String(UNUSED_CLIENT_DAYS)})
  and c.client_id <> '${CLI_CLIENT_ID}' and c.client_id not like 'app:%'
  and c.client_id not like 'sa:%' and c.disabled is not true
  and not exists (select from oauth_consent x where x.client_id = c.client_id)
  and not exists (select from oauth_revocation x where x.client_id = c.client_id)
  and not exists (select from oauth_refresh_token x where x.client_id = c.client_id)
  and not exists (select from oauth_access_token x where x.client_id = c.client_id)
  and not exists (select from service_account_key x where x.client_id = c.client_id)
  and not exists (select from device_code x where x.oauth_client_id = c.client_id)`;

/**
 * Removes the apps that registered themselves and that nobody ever allowed.
 * It runs here, at start and as the tables' owner, so the api itself needs no
 * right to delete a client. A client with any sign of use stays: a consent, a
 * token, or a revocation, which still refuses the tokens issued before it. So
 * does a disabled one, which could register again without its row. The clients
 * the api makes itself stay too: `mb`, the declared apps and the service
 * accounts.
 *
 * The rows are locked first, and a row somebody is allowing at that moment is
 * left alone. From then on nobody can allow a locked one, so the second
 * statement, which looks again, also sees a consent given just before the lock.
 *
 * Housekeeping never keeps the api from starting: a failure is logged, nothing
 * is removed, and the next start tries again.
 */
export async function removeUnusedClients(
  migratorUrl: string,
  logger: Logger,
): Promise<void> {
  try {
    await withMigrationLock(migratorUrl, async (client) => {
      await client.query("begin");
      await client.query("set local lock_timeout = '5s'");
      await client.query("set local statement_timeout = '30s'");
      const { rows } = await client.query<{ id: string }>(
        `select c.id from oauth_client c where ${UNUSED}
         order by c.created_at limit $1 for update of c skip locked`,
        [UNUSED_CLIENTS_AT_ONCE],
      );
      const removed = await client.query(
        `delete from oauth_client c where c.id = any($1) and ${UNUSED}`,
        [rows.map(({ id }) => id)],
      );
      await client.query("commit");
      logger.info("Unused app registrations removed", {
        removed: removed.rowCount ?? 0,
      });
    });
  } catch (error) {
    logger.error(
      "Unused app registrations were not removed; the next start tries again",
      describeError(error),
    );
  }
}

export class RecordDeclarationNarrowed extends Error {
  readonly code = "records.declaration_narrowed";
  readonly rule =
    "Live records keep their date kind, and published fields fit the proposed declaration.";
  readonly suggestion =
    "Keep the date kind, or hide the live records before changing it; correct incompatible fields before deploying.";
  get value(): number {
    return this.count;
  }
  constructor(
    readonly type: string,
    readonly field: string | null,
    readonly count: number,
    readonly record_id: string,
  ) {
    super(
      `records.declaration_narrowed: ${type}.${field ?? "fields"} rejects ${String(count)} current records; example ${record_id}. Keep the old declaration or correct the records first.`,
    );
    this.name = "RecordDeclarationNarrowed";
  }
}

/**
 * Writes the project's record types, the declarations the record_version
 * trigger checks fields against, in one transaction. A type no longer
 * declared is retired and keeps its records; a type declared again returns.
 */
export async function deployRecordTypes(
  migratorUrl: string,
  types: readonly CatalogRecordType[],
): Promise<void> {
  await withMigrationLock(migratorUrl, async (client) => {
    await client.query("begin");
    try {
      await writeRecordTypes(client, types);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function writeRecordTypes(
  client: pg.Client,
  types: readonly CatalogRecordType[],
): Promise<void> {
  // Target and field validators take KEY SHARE, so writes cannot race this check.
  await client.query(
    "select name from record_type where name=any($1::text[]) order by name for update",
    [types.map((type) => type.name)],
  );
  const { rows: refused } = await client.query<{
    type: string;
    field: string | null;
    count: number;
    record_id: string;
  }>(
    `with proposed as (
          select t->>'name' as name,t->'fields' as fields,t->'attach' as attach,
            coalesce((t->>'publish')::boolean,false) as publish
          from jsonb_array_elements($1::jsonb) t
        ), problems as materialized (
          select r.type,r.id,case
            when p.attach->>'date' is distinct from t.attach->>'date'
              then jsonb_build_object('field','attach.date')
            when p.publish then public.record_fields_problem(r.type,v.fields,p.fields)
          end as problem
          from proposed p join record_type t on t.name=p.name join record r on r.type=p.name
          join lateral (select fields,hidden from record_version where record_id=r.id order by version desc limit 1) v on not v.hidden
        )
        select type,problem->>'field' as field,count(*)::int as count,min(id::text) as record_id
        from problems where problem is not null group by type,problem->>'field'
        order by type,field nulls first limit 1`,
    [JSON.stringify(types)],
  );
  const problem = refused[0];
  if (problem)
    throw new RecordDeclarationNarrowed(
      problem.type,
      problem.field,
      problem.count,
      problem.record_id,
    );
  await client.query(
    `insert into record_type(name,entity,key,attach,fields,edit,roles,publish,deployed_at,retired_at)
        select t->>'name',t->>'entity',t->>'key',
          case when t ? 'split_by' then t->'attach'||jsonb_build_object('split_by',t->'split_by')
            else t->'attach' end,t->'fields',t->>'edit',
          array(select jsonb_array_elements_text(coalesce(t->'roles','[]'))),coalesce((t->>'publish')::boolean,false),
          clock_timestamp(),null
        from jsonb_array_elements($1::jsonb) as d(t)
        on conflict(name) do update set entity=excluded.entity,key=excluded.key,attach=excluded.attach,
          fields=excluded.fields,edit=excluded.edit,roles=excluded.roles,publish=excluded.publish,
          deployed_at=excluded.deployed_at,retired_at=null
        where (record_type.entity,record_type.key,record_type.attach,record_type.fields,record_type.edit,
          record_type.roles,record_type.publish,record_type.retired_at)
          is distinct from (excluded.entity,excluded.key,excluded.attach,excluded.fields,excluded.edit,
          excluded.roles,excluded.publish,null::timestamptz)`,
    [JSON.stringify(types)],
  );
  await client.query(
    "update record_type set retired_at=clock_timestamp() where retired_at is null and name<>all($1::text[])",
    [types.map((type) => type.name)],
  );
}

/** Record declarations and cancellation authority move to the new release together. */
export async function deployProjectConfiguration(
  migratorUrl: string,
  catalog: Pick<PageCatalog, "record_types">,
  configuration: DeliveryConfiguration,
  /** The bindings that guests of an open demo may send; none where that is off. */
  guestActions: readonly string[] = [],
): Promise<void> {
  await withMigrationLock(migratorUrl, async (client) => {
    await client.query("begin");
    try {
      const result = await client.query(
        `insert into delivery_configuration(singleton,project_name,digest,action_bindings,channels,guest_actions)
          values(true,$1,$2,$3,$4,$5) on conflict(singleton) do update
          set digest=excluded.digest,action_bindings=excluded.action_bindings,channels=excluded.channels,
            guest_actions=excluded.guest_actions
          where delivery_configuration.project_name=excluded.project_name returning singleton`,
        [
          configuration.project,
          configuration.digest,
          configuration.actions,
          configuration.channels,
          guestActions,
        ],
      );
      if (result.rowCount !== 1)
        throw new Error(
          "delivery.project_mismatch: stop old API and jobs before an operator migrates the project identity",
        );
      await writeRecordTypes(client, catalog.record_types);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

if (import.meta.main) {
  const url = readDatabaseUrl(process.env, "MIGRATOR_DATABASE_URL");
  await migrateDatabase(url);
  await removeUnusedClients(url, createLogger("info"));
  const root = readProjectRoot(process.env);
  const files = loadPageCatalog(root);
  // A queued send is bound to the origins in use (services/action-send.ts), and the
  // database cancels deliveries by these bindings.
  const catalog = {
    ...files,
    connections: deployedConnections(
      files.connections,
      readConnectionOrigins(process.env),
    ),
  };
  // From here on the take asks the database, so a deploy with anonymous access off, or
  // without `guests: true`, ends the sends of guests that still wait.
  const open = loadAnonymous(root, process.env.ALLOW_ANONYMOUS_ACCESS) !== null;
  await deployProjectConfiguration(
    url,
    catalog,
    deliveryConfiguration(root, catalog),
    open ? guestBindings(catalog) : [],
  );
}
