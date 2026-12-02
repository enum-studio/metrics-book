CREATE TABLE "quality_project_day" (
	"day" date PRIMARY KEY NOT NULL,
	"score" smallint NOT NULL,
	"documentation_score" smallint NOT NULL,
	"type_scores" jsonb NOT NULL,
	"build_sha" text NOT NULL,
	CONSTRAINT "quality_project_day_score_check" CHECK ("quality_project_day"."score" >= 0 and "quality_project_day"."score" <= 100),
	CONSTRAINT "quality_project_day_documentation_score_check" CHECK ("quality_project_day"."documentation_score" >= 0 and "quality_project_day"."documentation_score" <= 100),
	CONSTRAINT "quality_project_day_type_scores_check" CHECK (jsonb_typeof("quality_project_day"."type_scores") = 'object' and ("quality_project_day"."type_scores" - array['metric', 'model', 'dataset', 'source']) = '{}'::jsonb and jsonb_path_exists("quality_project_day"."type_scores", '$.*?(((((((((((((((((@.type() != "object" || !(exists (@."score"))) || @."score".type() != "number") || @."score" < 0) || @."score" > 100) || !(exists (@."documentation_score"))) || @."documentation_score".type() != "number") || @."documentation_score" < 0) || @."documentation_score" > 100) || !(exists (@."count"))) || @."count".type() != "number") || @."count" < 0) || @."count".floor() != @."count") || !(exists (@."poor"))) || @."poor".type() != "number") || @."poor" < 0) || @."poor".floor() != @."poor") || @."poor" > @."count")'::jsonpath, '{}', true) is false),
	CONSTRAINT "quality_project_day_build_sha_check" CHECK ("quality_project_day"."build_sha" ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
);
--> statement-breakpoint
CREATE TABLE "quality_score" (
	"resource_kind" text NOT NULL,
	"resource_key" text NOT NULL,
	"label" text NOT NULL,
	"area" text,
	"weight" numeric NOT NULL,
	"score" smallint NOT NULL,
	"documentation_score" smallint NOT NULL,
	"dimensions" jsonb NOT NULL,
	"checks" jsonb NOT NULL,
	"template_file" text,
	"build_sha" text NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quality_score_pkey" PRIMARY KEY("resource_kind","resource_key"),
	CONSTRAINT "quality_score_resource_kind_check" CHECK ("quality_score"."resource_kind" in ('metric', 'dataset', 'model', 'source')),
	CONSTRAINT "quality_score_resource_key_check" CHECK (char_length("quality_score"."resource_key") >= 1 and char_length("quality_score"."resource_key") <= 300 and "quality_score"."resource_key" !~ '[[:space:][:cntrl:]/]'),
	CONSTRAINT "quality_score_weight_check" CHECK ("quality_score"."weight" > 0 and "quality_score"."weight" <= 10000),
	CONSTRAINT "quality_score_score_check" CHECK ("quality_score"."score" >= 0 and "quality_score"."score" <= 100),
	CONSTRAINT "quality_score_documentation_score_check" CHECK ("quality_score"."documentation_score" >= 0 and "quality_score"."documentation_score" <= 100),
	CONSTRAINT "quality_score_label_check" CHECK (char_length("quality_score"."label") >= 1 and char_length("quality_score"."label") <= 300 and "quality_score"."label" !~ '[[:cntrl:]]'),
	CONSTRAINT "quality_score_area_check" CHECK (char_length("quality_score"."area") >= 1 and char_length("quality_score"."area") <= 100 and "quality_score"."area" !~ '[[:cntrl:]]'),
	CONSTRAINT "quality_score_dimensions_check" CHECK (jsonb_typeof("quality_score"."dimensions") = 'array' and jsonb_array_length("quality_score"."dimensions") <= 4 and jsonb_path_exists("quality_score"."dimensions", '$[*]?((((((((((((@.type() != "object" || !(exists (@."name"))) || @."name".type() != "string") || !(((@."name" == "documentation" || @."name" == "ownership") || @."name" == "tests") || @."name" == "freshness")) || !(exists (@."points"))) || @."points".type() != "number") || @."points" < 0) || @."points" > 100) || !(exists (@."max"))) || @."max".type() != "number") || @."max" < 0) || @."max" > 100) || @."points" > @."max")'::jsonpath, '{}', true) is false),
	CONSTRAINT "quality_score_checks_check" CHECK (jsonb_typeof("quality_score"."checks") = 'array' and jsonb_array_length("quality_score"."checks") <= 200 and octet_length("quality_score"."checks"::text) <= 131072 and jsonb_path_exists("quality_score"."checks", '$[*]?((((((((((((((((((((((((((((@.type() != "object" || !(exists (@."dimension"))) || @."dimension".type() != "string") || !(((@."dimension" == "documentation" || @."dimension" == "ownership") || @."dimension" == "tests") || @."dimension" == "freshness")) || !(exists (@."check"))) || @."check".type() != "string") || @."check" == "") || !(exists (@."points"))) || @."points".type() != "number") || @."points" < 0) || @."points" > 100) || !(exists (@."earned"))) || @."earned".type() != "number") || @."earned" < 0) || @."earned" > 1) || !(exists (@."who"))) || @."who".type() != "string") || !((@."who" == "git" || @."who" == "app") || @."who" == "measured")) || !(exists (@."required"))) || @."required".type() != "boolean") || !(exists (@."file"))) || !(@."file".type() == "string" || @."file".type() == "null")) || @."file" like_regex "^(.{100}){3}." flag "s") || !(exists (@."detail"))) || !(@."detail".type() == "string" || @."detail".type() == "null")) || @."detail" like_regex "^(.{100}){5}." flag "s") || !(exists (@."origin"))) || !(@."origin".type() == "string" || @."origin".type() == "null")) || @."origin" like_regex "^(.{100}){3}." flag "s")'::jsonpath, '{}', true) is false),
	CONSTRAINT "quality_score_template_file_check" CHECK (char_length("quality_score"."template_file") >= 1 and char_length("quality_score"."template_file") <= 512 and "quality_score"."template_file" !~ '[[:cntrl:]]'),
	CONSTRAINT "quality_score_build_sha_check" CHECK ("quality_score"."build_sha" ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
);
--> statement-breakpoint
CREATE TABLE "quality_score_day" (
	"day" date NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_key" text NOT NULL,
	"score" smallint NOT NULL,
	"documentation_score" smallint NOT NULL,
	"weight" numeric NOT NULL,
	CONSTRAINT "quality_score_day_pkey" PRIMARY KEY("day","resource_kind","resource_key"),
	CONSTRAINT "quality_score_day_resource_kind_check" CHECK ("quality_score_day"."resource_kind" in ('metric', 'dataset', 'model', 'source')),
	CONSTRAINT "quality_score_day_resource_key_check" CHECK (char_length("quality_score_day"."resource_key") >= 1 and char_length("quality_score_day"."resource_key") <= 300 and "quality_score_day"."resource_key" !~ '[[:space:][:cntrl:]/]'),
	CONSTRAINT "quality_score_day_weight_check" CHECK ("quality_score_day"."weight" > 0 and "quality_score_day"."weight" <= 10000),
	CONSTRAINT "quality_score_day_score_check" CHECK ("quality_score_day"."score" >= 0 and "quality_score_day"."score" <= 100),
	CONSTRAINT "quality_score_day_documentation_score_check" CHECK ("quality_score_day"."documentation_score" >= 0 and "quality_score_day"."documentation_score" <= 100)
);
--> statement-breakpoint
CREATE INDEX "quality_score_day_resource_idx" ON "quality_score_day" USING btree ("resource_kind","resource_key","day");
--> statement-breakpoint
-- The quality score (docs/specs/2026-11-30-quality-score.md, Q5): the runner's
-- quality job replaces the rows through jobs_rw, and the api reads them
-- through api_rw and writes nothing. backup_reader keeps its default read.
REVOKE ALL ON public.quality_score, public.quality_score_day, public.quality_project_day FROM PUBLIC, api_rw, jobs_rw, audit_writer, sync_grant_consumer;
--> statement-breakpoint
GRANT SELECT ON public.quality_score, public.quality_score_day, public.quality_project_day TO api_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.quality_score, public.quality_score_day, public.quality_project_day TO jobs_rw;
--> statement-breakpoint
-- The business_owner check needs to know which metrics have an owner, never
-- who: the key column only, so `select email` stays refused.
GRANT SELECT (metric_key) ON public.metric_owner TO jobs_rw;
