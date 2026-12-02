-- A publish or rollback records the run it is about to serve before the
-- warehouse switches (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
-- decision 1). Until a passed publish or rollback step starts at or after the
-- intent, every data exit masks and denies by the union of the served run's
-- and each pending run's recorded tags and flags. A request whose masking was
-- read before the intent is refused if the runs in force changed by the time
-- anfra answered (lineage-flags.ts confirmRunsInForce), so an answer is
-- served only when no switch began between its masking read and its last row.
CREATE TABLE "publish_intent" (
	"run_id" uuid NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	CONSTRAINT "publish_intent_pkey" PRIMARY KEY("run_id","requested_at")
);
--> statement-breakpoint
ALTER TABLE "publish_intent" ADD CONSTRAINT "publish_intent_run_id_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."run"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
REVOKE ALL ON public.publish_intent FROM PUBLIC, api_rw, jobs_rw;
--> statement-breakpoint
GRANT SELECT ON public.publish_intent TO api_rw;
--> statement-breakpoint
-- The runner writes an intent once and never changes or deletes it: a later
-- passed publish or rollback resolves it.
GRANT SELECT, INSERT ON public.publish_intent TO jobs_rw;