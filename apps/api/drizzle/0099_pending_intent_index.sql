-- Every data request reads the runs in force (lineage-flags.ts RUNS_IN_FORCE):
-- the newest passed publish or rollback step, and each publish_intent
-- requested after that step started (round 6 general L5). An intent is
-- compared with that one newest time, never with every step, so these two
-- indexes keep the read at one index probe per side however many intents and
-- steps accumulate.
CREATE INDEX "publish_intent_requested_at_idx" ON "publish_intent" USING btree ("requested_at");--> statement-breakpoint
CREATE INDEX "run_step_served_idx" ON "run_step" USING btree ("started_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "run_step"."status" = 'passed' and "run_step"."kind" in ('publish', 'rollback');