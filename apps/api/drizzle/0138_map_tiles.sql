CREATE TABLE "map_tile" (
	"version" text NOT NULL,
	"z" smallint NOT NULL,
	"x" integer NOT NULL,
	"y" integer NOT NULL,
	"data" "bytea" NOT NULL,
	CONSTRAINT "map_tile_version_z_x_y_pk" PRIMARY KEY("version","z","x","y"),
	CONSTRAINT "map_tile_place_check" CHECK ("map_tile"."z" >= 0 and "map_tile"."z" <= 15 and "map_tile"."x" >= 0 and "map_tile"."x" <= (1 << "map_tile"."z") - 1 and "map_tile"."y" >= 0 and "map_tile"."y" <= (1 << "map_tile"."z") - 1),
	CONSTRAINT "map_tile_data_check" CHECK (octet_length("map_tile"."data") >= 1 and octet_length("map_tile"."data") <= 1048576 and substring("map_tile"."data" from 1 for 2) = decode('1f8b', 'hex'))
);
--> statement-breakpoint
CREATE TABLE "map_tile_set" (
	"version" text PRIMARY KEY NOT NULL,
	"places_digest" text NOT NULL,
	"build" text NOT NULL,
	"areas" jsonb NOT NULL,
	"names" jsonb NOT NULL,
	"tiles" integer NOT NULL,
	"bytes" bigint NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"run_id" uuid NOT NULL,
	CONSTRAINT "map_tile_set_shape_check" CHECK ("map_tile_set"."version" ~ '^[0-9a-f]{16,64}$' and "map_tile_set"."places_digest" ~ '^[0-9a-f]{64}$' and "map_tile_set"."build" ~ '^[0-9]{8}$' and "map_tile_set"."tiles" > 0 and "map_tile_set"."bytes" > 0),
	CONSTRAINT "map_tile_set_lists_check" CHECK (jsonb_typeof("map_tile_set"."areas") = 'array' and octet_length("map_tile_set"."areas"::text) <= 1048576 and jsonb_typeof("map_tile_set"."names") = 'array' and octet_length("map_tile_set"."names"::text) <= 1048576)
);
--> statement-breakpoint
ALTER TABLE "map_tile" ADD CONSTRAINT "map_tile_version_map_tile_set_version_fk" FOREIGN KEY ("version") REFERENCES "public"."map_tile_set"("version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_tile_set" ADD CONSTRAINT "map_tile_set_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "map_tile_set_one_uidx" ON "map_tile_set" USING btree ((true));--> statement-breakpoint
-- The tiles are gzip already: keep them out of line and uncompressed.
ALTER TABLE public.map_tile ALTER COLUMN data SET STORAGE EXTERNAL;
--> statement-breakpoint
REVOKE ALL ON TABLE public.map_tile_set, public.map_tile FROM PUBLIC, api_rw, jobs_rw, backup_reader;
--> statement-breakpoint
GRANT SELECT ON TABLE public.map_tile_set, public.map_tile TO api_rw;
--> statement-breakpoint
-- The job replaces the set. Its tiles go with it through the foreign key, so
-- the job can neither read, change nor delete one tile.
GRANT SELECT, INSERT, DELETE ON TABLE public.map_tile_set TO jobs_rw;
--> statement-breakpoint
GRANT UPDATE (names, places_digest, fetched_at, run_id) ON TABLE public.map_tile_set TO jobs_rw;
--> statement-breakpoint
GRANT INSERT ON TABLE public.map_tile TO jobs_rw;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.map_tile_set, public.map_tile TO backup_reader;
