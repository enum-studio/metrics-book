-- Catalog > Data sources and the state of the models read the newest loads, and
-- a page shows the loads of at most some weeks. Other jobs record far more runs
-- than loads do, so the index holds the loads alone.
--
-- It is built when the api starts, inside the migration transaction, so not
-- CONCURRENTLY. Until that commits, `run` can be read but not written: a job
-- that starts or ends then waits.
CREATE INDEX "run_load_started_idx" ON "run" USING btree ("started_at") WHERE "run"."job" in ('load', 'chain');
