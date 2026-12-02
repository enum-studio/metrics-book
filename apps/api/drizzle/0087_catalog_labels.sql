CREATE TABLE "catalog_label" (
	"name" text PRIMARY KEY NOT NULL,
	"description" text NOT NULL,
	"applies_when" text NOT NULL,
	"color" text,
	"template" text,
	CONSTRAINT "catalog_label_name_check" CHECK ("catalog_label"."name" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "catalog_label_description_check" CHECK (char_length("catalog_label"."description") between 1 and 500),
	CONSTRAINT "catalog_label_applies_when_check" CHECK (char_length("catalog_label"."applies_when") between 1 and 500),
	CONSTRAINT "catalog_label_color_check" CHECK ("catalog_label"."color" in ('gray', 'blue', 'green', 'amber', 'red', 'violet', 'teal', 'pink')),
	CONSTRAINT "catalog_label_template_check" CHECK ("catalog_label"."template" ~ '^[a-z][a-z0-9_]*@[1-9][0-9]*$')
);
--> statement-breakpoint
REVOKE ALL ON public.catalog_label FROM PUBLIC, api_rw, jobs_rw;
--> statement-breakpoint
GRANT SELECT ON public.catalog_label TO api_rw;
--> statement-breakpoint
-- The catalog job replaces the declared labels with the graph.
GRANT INSERT, DELETE ON public.catalog_label TO jobs_rw;
