-- pgvector is not a trusted extension (its vector.control has no trusted = true),
-- so the migrator, who is not a superuser, cannot create it. The postgres init
-- script creates it as the superuser (stack/postgres/init); this statement only
-- skips when it is there, and a database made before that fails with the way out.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN insufficient_privilege OR undefined_file THEN
  RAISE EXCEPTION 'the vector extension is missing and the migrator cannot create it: recreate the database volume so the postgres init script installs it: `mb dev reset` for the dev stack, `pnpm --filter @metrics-book/api db:test:down` for the api test database (%)', SQLERRM
    USING ERRCODE = 'insufficient_privilege';
END
$$;--> statement-breakpoint
CREATE TABLE "catalog_edge" (
	"child_id" text NOT NULL,
	"parent_id" text NOT NULL,
	"level" text NOT NULL,
	"edge_type" text NOT NULL,
	CONSTRAINT "catalog_edge_child_id_parent_id_pk" PRIMARY KEY("child_id","parent_id"),
	CONSTRAINT "catalog_edge_level_check" CHECK ("catalog_edge"."level" in ('table', 'column')),
	CONSTRAINT "catalog_edge_edge_type_check" CHECK ("catalog_edge"."edge_type" in ('contains', 'loads', 'child_table', 'depends_on', 'pass_through', 'rename', 'transformation', 'reads', 'uses', 'related')),
	CONSTRAINT "catalog_edge_not_self_check" CHECK ("catalog_edge"."child_id" <> "catalog_edge"."parent_id")
);
--> statement-breakpoint
CREATE TABLE "catalog_node" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"layer" text NOT NULL,
	"name" text NOT NULL,
	"label" text,
	"description" text,
	"attrs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dataset" text,
	"datasets" text[] DEFAULT '{}'::text[] NOT NULL,
	"template" text,
	"search_text" text,
	"search_tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', coalesce(search_text, ''))) STORED,
	"embedding" vector(1536),
	"embedding_model" text,
	"embedding_hash" text,
	"synced_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "catalog_node_kind_check" CHECK ("catalog_node"."kind" in ('source', 'resource', 'raw_table', 'raw_column', 'dbt_model', 'dbt_column', 'model', 'dimension', 'metric', 'dataset', 'term', 'report')),
	CONSTRAINT "catalog_node_id_kind_check" CHECK (starts_with("catalog_node"."id", "catalog_node"."kind" || ':') or (starts_with("catalog_node"."id", 'template:') and strpos("catalog_node"."id", '/') > 10 and starts_with(substr("catalog_node"."id", strpos("catalog_node"."id", '/') + 1), "catalog_node"."kind" || ':'))),
	CONSTRAINT "catalog_node_datasets_check" CHECK (case when coalesce(array_ndims("catalog_node"."datasets"), 1) <> 1 then false else array_position("catalog_node"."datasets", null::text) is null and array_position("catalog_node"."datasets", ''::text) is null end),
	CONSTRAINT "catalog_node_dataset_in_datasets_check" CHECK ("catalog_node"."dataset" is null or "catalog_node"."dataset" = any("catalog_node"."datasets")),
	CONSTRAINT "catalog_node_layer_check" CHECK ("catalog_node"."layer" in ('source', 'raw', 'staging', 'intermediate', 'mart', 'semantic', 'report')),
	CONSTRAINT "catalog_node_embedding_all_or_none_check" CHECK (("catalog_node"."embedding_model" is null) = ("catalog_node"."embedding_hash" is null) and ("catalog_node"."embedding_hash" is null) = ("catalog_node"."embedding" is null)),
	CONSTRAINT "catalog_node_embedding_hash_check" CHECK ("catalog_node"."embedding_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "catalog_sync" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid,
	"git_sha" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"input_hash" text,
	CONSTRAINT "catalog_sync_status_check" CHECK ("catalog_sync"."status" in ('running', 'passed', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "embedding_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"tokens" integer NOT NULL,
	"cost_micro_usd" bigint NOT NULL,
	"purpose" text NOT NULL,
	"tokens_estimated" boolean NOT NULL,
	CONSTRAINT "embedding_usage_provider_check" CHECK ("embedding_usage"."provider" in ('openai', 'gemini')),
	CONSTRAINT "embedding_usage_tokens_check" CHECK ("embedding_usage"."tokens" >= 0),
	CONSTRAINT "embedding_usage_cost_micro_usd_check" CHECK ("embedding_usage"."cost_micro_usd" >= 0),
	CONSTRAINT "embedding_usage_purpose_check" CHECK ("embedding_usage"."purpose" in ('document', 'query'))
);
--> statement-breakpoint
ALTER TABLE "catalog_edge" ADD CONSTRAINT "catalog_edge_child_id_catalog_node_id_fk" FOREIGN KEY ("child_id") REFERENCES "public"."catalog_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_edge" ADD CONSTRAINT "catalog_edge_parent_id_catalog_node_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."catalog_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_sync" ADD CONSTRAINT "catalog_sync_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "catalog_edge_parent_id_idx" ON "catalog_edge" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "catalog_node_kind_idx" ON "catalog_node" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "catalog_node_dataset_idx" ON "catalog_node" USING btree ("dataset");--> statement-breakpoint
CREATE INDEX "catalog_node_datasets_idx" ON "catalog_node" USING gin ("datasets");--> statement-breakpoint
CREATE INDEX "catalog_node_search_tsv_idx" ON "catalog_node" USING gin ("search_tsv");

-- synced_at is the database's clock: set by its default at an insert and by
-- this trigger at an update, never by the writer (the grants below leave the
-- column out). A node's age is how long since the last sync touched it.
CREATE FUNCTION catalog_node_synced_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.synced_at := clock_timestamp();
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER catalog_node_synced_at BEFORE UPDATE ON "catalog_node"
  FOR EACH ROW EXECUTE FUNCTION catalog_node_synced_at();--> statement-breakpoint

-- The grants, added by hand below what drizzle-kit wrote. The catalog job
-- (jobs_rw) replaces the graph and records its sync; the api only reads it.
-- audit_writer and warehouse get nothing.
-- By column, so synced_at, search_tsv (generated) and a node's id after it is
-- made are never the writer's.
grant select, delete on catalog_node to jobs_rw;--> statement-breakpoint
grant insert (id, kind, layer, name, label, description, attrs, dataset, datasets, template, search_text, embedding, embedding_model, embedding_hash) on catalog_node to jobs_rw;--> statement-breakpoint
grant update (kind, layer, name, label, description, attrs, dataset, datasets, template, search_text, embedding, embedding_model, embedding_hash) on catalog_node to jobs_rw;--> statement-breakpoint
grant select, insert, update, delete on catalog_edge to jobs_rw;--> statement-breakpoint
-- A sync record is added and finished, never deleted: the graph replace does not need it.
grant select, insert, update on catalog_sync to jobs_rw;--> statement-breakpoint
grant select on catalog_node, catalog_edge, catalog_sync to api_rw;--> statement-breakpoint
-- A call is counted once and never changed. Both writers name their columns:
-- id comes from the sequence and at from the database's clock.
grant select on embedding_usage to jobs_rw, api_rw;--> statement-breakpoint
grant insert (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated) on embedding_usage to jobs_rw, api_rw;--> statement-breakpoint
grant usage on sequence embedding_usage_id_seq to jobs_rw, api_rw;
