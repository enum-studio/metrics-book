CREATE TABLE "audit_event" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"via" text NOT NULL,
	"client_id" text,
	"session_id" text,
	"request_id" uuid NOT NULL,
	"action" text NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"decision" text NOT NULL,
	"reason" text,
	"dataset" text,
	"metrics" text[],
	"aql_hash" text,
	"sql_hash" text,
	"rows" integer,
	"bytes" bigint,
	"duration_ms" integer,
	"status" text,
	"error" text,
	CONSTRAINT "audit_event_principal_kind_check" CHECK ("audit_event"."principal_kind" in ('person', 'service_account')),
	CONSTRAINT "audit_event_via_check" CHECK ("audit_event"."via" in ('browser', 'mcp', 'api', 'cli')),
	CONSTRAINT "audit_event_decision_check" CHECK ("audit_event"."decision" in ('allow', 'deny'))
);
--> statement-breakpoint
CREATE TABLE "query_rate" (
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "query_rate_principal_kind_principal_id_window_start_pk" PRIMARY KEY("principal_kind","principal_id","window_start"),
	CONSTRAINT "query_rate_count_check" CHECK ("query_rate"."count" >= 1)
);
--> statement-breakpoint
CREATE INDEX "audit_event_request_id_idx" ON "audit_event" USING btree ("request_id");--> statement-breakpoint

-- The grants, added by hand below what drizzle-kit wrote. audit_writer
-- inserts and does nothing else: no select, so even a stolen
-- AUDIT_DATABASE_URL reads nothing back. api_rw reads the log for the admin's
-- audit view and cannot write it.
grant insert on audit_event to audit_writer;--> statement-breakpoint
grant usage on sequence audit_event_id_seq to audit_writer;--> statement-breakpoint
grant select on audit_event to api_rw;--> statement-breakpoint
-- A query counts itself with an upsert, and each window's old rows are deleted.
grant select, insert, update, delete on query_rate to api_rw;
