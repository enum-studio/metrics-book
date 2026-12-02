-- Keep the oldest pending chain. Record later requests as skipped so the
-- completion trigger closes them without changing any shared original run.
LOCK TABLE public.job_request IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
WITH ranked AS (
  SELECT id, job, trigger, run_id AS previous_run_id,
    row_number() OVER (ORDER BY requested_at, id) AS position
  FROM public.job_request WHERE job = 'chain' AND completed_at IS NULL
), closing AS MATERIALIZED (
  SELECT id, job, trigger, previous_run_id, gen_random_uuid() AS closed_run_id
  FROM ranked WHERE position > 1
), recorded AS (
  INSERT INTO public.run (id, job, trigger, git_sha, status, finished_at, error)
  SELECT closed_run_id, job, trigger, 'migration-0037', 'skipped', now(),
    'Closed duplicate pending chain request.' FROM closing RETURNING id
), relinked AS (
  UPDATE public.job_request SET run_id = closing.closed_run_id,
    taken_at = coalesce(taken_at, now())
  FROM closing JOIN recorded ON recorded.id = closing.closed_run_id
  WHERE job_request.id = closing.id RETURNING job_request.id
), stopped AS (
  UPDATE public.run SET status = 'skipped', finished_at = coalesce(finished_at, now()),
    error = 'Closed duplicate pending chain request.'
  FROM closing JOIN relinked ON relinked.id = closing.id
  WHERE run.id = closing.previous_run_id AND run.status = 'running'
    AND NOT EXISTS (
      SELECT 1 FROM public.job_request kept WHERE kept.run_id = run.id
        AND NOT EXISTS (SELECT 1 FROM closing WHERE closing.id = kept.id)
    ) RETURNING run.id
)
SELECT count(*) FROM stopped;
--> statement-breakpoint
CREATE UNIQUE INDEX "job_request_pending_chain_uidx" ON "job_request" USING btree ("job") WHERE "job_request"."job" = 'chain' and "job_request"."completed_at" is null;
