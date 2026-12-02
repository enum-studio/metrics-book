CREATE TABLE "query_result" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"dataset" text NOT NULL,
	"aql_hash" text NOT NULL,
	"sql_hash" text NOT NULL,
	"columns" jsonb NOT NULL,
	"total_rows" integer NOT NULL,
	"bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "query_result_principal_unique" UNIQUE("id","principal_kind","principal_id"),
	CONSTRAINT "query_result_rows_check" CHECK ("query_result"."total_rows" >= 0),
	CONSTRAINT "query_result_bytes_check" CHECK ("query_result"."bytes" >= 0),
	CONSTRAINT "query_result_principal_check" CHECK ("query_result"."principal_kind" in ('person', 'service_account')),
	CONSTRAINT "query_result_retention_check" CHECK ("query_result"."expires_at" = "query_result"."created_at" + interval '24 hours')
);
--> statement-breakpoint
CREATE TABLE "query_result_link" (
	"connection" jsonb NOT NULL,
	"digest" "bytea" PRIMARY KEY NOT NULL,
	"result_id" uuid NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "query_result_link_digest_check" CHECK (octet_length("query_result_link"."digest") = 32),
	CONSTRAINT "query_result_link_principal_check" CHECK ("query_result_link"."principal_kind" in ('person', 'service_account')),
	CONSTRAINT "query_result_link_retention_check" CHECK ("query_result_link"."expires_at" <= "query_result_link"."created_at" + interval '15 minutes')
);
--> statement-breakpoint
CREATE TABLE "query_result_row" (
	"result_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"cells" jsonb NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	CONSTRAINT "query_result_row_result_id_ordinal_pk" PRIMARY KEY("result_id","ordinal"),
	CONSTRAINT "query_result_row_ordinal_check" CHECK ("query_result_row"."ordinal" >= 0)
);
--> statement-breakpoint
ALTER TABLE "query_result_link" ADD CONSTRAINT "query_result_link_principal_fk" FOREIGN KEY ("result_id","principal_kind","principal_id") REFERENCES "public"."query_result"("id","principal_kind","principal_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_result_row" ADD CONSTRAINT "query_result_row_principal_fk" FOREIGN KEY ("result_id","principal_kind","principal_id") REFERENCES "public"."query_result"("id","principal_kind","principal_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "query_result_owner_idx" ON "query_result" USING btree ("principal_kind","principal_id","created_at");--> statement-breakpoint
CREATE INDEX "query_result_expiry_idx" ON "query_result" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "query_result_link_result_idx" ON "query_result_link" USING btree ("result_id");--> statement-breakpoint
GRANT SELECT, DELETE ON query_result TO api_rw;
GRANT INSERT (id, principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, expires_at) ON query_result TO api_rw;
GRANT SELECT, INSERT ON query_result_row TO api_rw;
GRANT SELECT ON query_result_link TO api_rw;
GRANT INSERT (digest, result_id, principal_kind, principal_id, expires_at, connection) ON query_result_link TO api_rw;
GRANT UPDATE (revoked_at) ON query_result_link TO api_rw;
--> statement-breakpoint
CREATE FUNCTION expire_query_results() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE deleted integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'));
  DELETE FROM public.query_result_link WHERE expires_at <= now();
  DELETE FROM public.query_result WHERE expires_at <= now();
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION expire_query_results() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION expire_query_results() TO jobs_rw;
--> statement-breakpoint
-- Rows arrive before final metadata without granting UPDATE or temporary tables.
ALTER TABLE query_result_row ALTER CONSTRAINT query_result_row_principal_fk DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "run_step" DROP CONSTRAINT "run_step_kind_check";--> statement-breakpoint
ALTER TABLE "run_step" ADD CONSTRAINT "run_step_kind_check" CHECK ("run_step"."kind" in ('dlt_pipeline', 'dlt_resource', 'dbt_build', 'dbt_model', 'publish', 'rollback', 'prepare_serving', 'lineage', 'embed', 'expire_results'));

--> statement-breakpoint
ALTER TABLE audit_event DROP CONSTRAINT audit_event_via_check;
--> statement-breakpoint
ALTER TABLE audit_event ADD CONSTRAINT audit_event_via_check CHECK (via in ('browser', 'mcp', 'api', 'cli', 'download_link'));

--> statement-breakpoint
ALTER TABLE query_result_link ADD CONSTRAINT query_result_link_connection_check CHECK (
  coalesce(
    jsonb_typeof(connection->'id') = 'string' and connection->>'id' <> '' and
    case connection->>'kind'
      when 'session' then principal_kind = 'person'
      when 'api_key' then principal_kind = 'service_account'
      when 'oauth' then principal_kind = 'person'
        and jsonb_typeof(connection->'sessionId') = 'string'
        and jsonb_typeof(connection->'issuedAt') = 'number'
        and jsonb_typeof(connection->'expiresAt') = 'number'
      when 'key_pair' then principal_kind = 'service_account'
        and jsonb_typeof(connection->'expiresAt') = 'number'
      else false end, false));
