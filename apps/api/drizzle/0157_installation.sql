CREATE TABLE "installation" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "installation_singleton_check" CHECK ("installation"."singleton")
);
--> statement-breakpoint
insert into public.installation default values;
--> statement-breakpoint
revoke all on public.installation from public, api_rw, jobs_rw;
grant select on public.installation to jobs_rw;
