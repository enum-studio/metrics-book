CREATE TABLE "page_preview" (
	"page_path" text NOT NULL,
	"role" text NOT NULL,
	"theme" text NOT NULL,
	"png" "bytea" NOT NULL,
	"sha256" text NOT NULL,
	"rendered_at" timestamp with time zone NOT NULL,
	"run_id" uuid NOT NULL,
	CONSTRAINT "page_preview_page_path_role_theme_pk" PRIMARY KEY("page_path","role","theme"),
	CONSTRAINT "page_preview_theme_check" CHECK ("page_preview"."theme" in ('light', 'dark')),
	CONSTRAINT "page_preview_path_check" CHECK ("page_preview"."page_path" <> '' and strpos("page_preview"."page_path", '..') = 0 and "page_preview"."page_path" !~ '[\\\x01-\x1f\x7f-\u009f]' and "page_preview"."page_path" !~ '(^|/)[.]?(/|$)'),
	CONSTRAINT "page_preview_role_check" CHECK ("page_preview"."role" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "page_preview_sha256_check" CHECK ("page_preview"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "page_preview_digest_check" CHECK ("page_preview"."sha256" = encode(sha256("page_preview"."png"), 'hex')),
	CONSTRAINT "page_preview_signature_check" CHECK (substring("page_preview"."png" from 1 for 8) = decode('89504e470d0a1a0a', 'hex')),
	CONSTRAINT "page_preview_rendered_at_check" CHECK (isfinite("page_preview"."rendered_at") and "page_preview"."rendered_at" >= timestamptz '0001-01-01 00:00:00+00' and "page_preview"."rendered_at" <= now() + interval '1 hour'),
	CONSTRAINT "page_preview_size_check" CHECK (octet_length("page_preview"."png") <= 5242880)
);
--> statement-breakpoint
ALTER TABLE "page_preview" ADD CONSTRAINT "page_preview_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON page_preview FROM PUBLIC, api_rw, jobs_rw, backup_reader;
GRANT SELECT ON page_preview TO api_rw;
GRANT MAINTAIN ON page_preview TO backup_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON page_preview TO jobs_rw;
