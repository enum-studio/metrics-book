CREATE TABLE "app_work" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app" text NOT NULL,
	"work" text NOT NULL,
	"key" text NOT NULL,
	"for_people" text[],
	"for_permission" text,
	"where_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"title" text NOT NULL,
	"open_name" text NOT NULL,
	"open_key" text,
	"due" date,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "app_work_names_check" CHECK ("app_work"."app" ~ '^[a-z][a-z0-9_]{0,62}$' and "app_work"."work" ~ '^[a-z][a-z0-9_]{0,62}$' and "app_work"."open_name" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "app_work_key_check" CHECK (char_length("app_work"."key") >= 1 and char_length("app_work"."key") <= 200 and "app_work"."key" !~ '[[:cntrl:]]'),
	CONSTRAINT "app_work_title_check" CHECK (char_length("app_work"."title") >= 1 and char_length("app_work"."title") <= 140 and "app_work"."title" !~ '[[:cntrl:]]'),
	CONSTRAINT "app_work_open_key_check" CHECK ("app_work"."open_key" is null or (char_length("app_work"."open_key") >= 1 and char_length("app_work"."open_key") <= 200 and "app_work"."open_key" !~ '[[:cntrl:]]')),
	CONSTRAINT "app_work_for_check" CHECK (("app_work"."for_people" is null) <> ("app_work"."for_permission" is null)),
	CONSTRAINT "app_work_people_check" CHECK ("app_work"."for_people" is null or (cardinality("app_work"."for_people") >= 1 and cardinality("app_work"."for_people") <= 50 and array_position("app_work"."for_people", null) is null)),
	CONSTRAINT "app_work_where_check" CHECK (jsonb_typeof("app_work"."where_values") = 'object' and octet_length("app_work"."where_values"::text) <= 65536 and ("app_work"."for_permission" is not null or "app_work"."where_values" = '{}'::jsonb)),
	CONSTRAINT "app_work_due_check" CHECK ("app_work"."due" is null or isfinite("app_work"."due"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "app_work_open_idx" ON "app_work" USING btree ("app","work","key") WHERE "app_work"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "app_work_permission_idx" ON "app_work" USING btree ("app","for_permission") WHERE "app_work"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "app_work_people_idx" ON "app_work" USING gin ("for_people") WHERE "app_work"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "app_work_ended_idx" ON "app_work" USING btree ("ended_at") WHERE "app_work"."ended_at" is not null;
--> statement-breakpoint
REVOKE ALL ON TABLE public.app_work FROM PUBLIC;
--> statement-breakpoint
-- In a backup, so what waited still waits after a restore.
GRANT SELECT ON TABLE public.app_work TO backup_reader;
--> statement-breakpoint
-- Sets a piece of work by the app's own key: an open one is updated, else one is made.
-- `created` tells the two apart. One lock for each app, so of two sets at once the second
-- counts the first: `most` holds. It also takes away what ended over 30 days ago.
CREATE FUNCTION public.app_work_set(app_name text,work_name text,work_key text,people text[],permission text,
  wanted jsonb,work_title text,opens_name text,opens_key text,due_on date,most integer)
RETURNS TABLE(id uuid,created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE held uuid; observed timestamptz;
BEGIN
  -- An attribute with no list of values would ask for nothing of anybody.
  IF jsonb_typeof(wanted) IS DISTINCT FROM 'object' OR EXISTS(SELECT FROM jsonb_each(wanted) w
      WHERE jsonb_typeof(w.value)<>'array' OR w.value='[]'::jsonb) THEN
    RAISE check_violation USING CONSTRAINT='app_work_where_check';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_work:'||app_name,0));
  observed=clock_timestamp();
  DELETE FROM public.app_work w WHERE w.id IN (SELECT o.id FROM public.app_work o
    WHERE o.ended_at<observed-interval '30 days' ORDER BY o.ended_at LIMIT 100 FOR UPDATE SKIP LOCKED);
  UPDATE public.app_work w SET for_people=people,for_permission=permission,where_values=wanted,title=work_title,
      open_name=opens_name,open_key=opens_key,due=due_on,updated_at=observed
    WHERE w.app=app_name AND w.work=work_name AND w.key=work_key AND w.ended_at IS NULL
    RETURNING w.id INTO held;
  IF held IS NOT NULL THEN
    RETURN QUERY SELECT held,false;
    RETURN;
  END IF;
  -- Without a number there would be no limit.
  IF ((SELECT count(*) FROM public.app_work w WHERE w.app=app_name AND w.ended_at IS NULL)<most) IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='app_work_open_limit';
  END IF;
  INSERT INTO public.app_work(app,work,key,for_people,for_permission,where_values,title,open_name,open_key,due,
      created_at,updated_at)
    VALUES(app_name,work_name,work_key,people,permission,wanted,work_title,opens_name,opens_key,due_on,observed,observed)
    RETURNING app_work.id INTO held;
  RETURN QUERY SELECT held,true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_set(text,text,text,text[],text,jsonb,text,text,text,date,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_set(text,text,text,text[],text,jsonb,text,text,text,date,integer) TO api_rw;
--> statement-breakpoint
-- Ends a piece. One that is not open is left as it is, and nothing says so.
CREATE FUNCTION public.app_work_end(app_name text,work_name text,work_key text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.app_work w SET ended_at=clock_timestamp()
    WHERE w.app=app_name AND w.work=work_name AND w.key=work_key AND w.ended_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_end(text,text,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_end(text,text,text) TO api_rw;
--> statement-breakpoint
-- What waits for one person. `opened` says, for each app they may open, what they may see
-- of it: [{app, permissions, works, opens, attributes}], where `works` and `opens` are the
-- entries whose permission they hold and `attributes` their assigned texts for the names
-- the app's file lists. A piece narrowed by any other name, or by one they have no value
-- for, is not theirs.
CREATE FUNCTION public.app_work_waiting(person text,opened jsonb) RETURNS TABLE(id uuid,app text,work text,
  title text,open_name text,open_key text,due date,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT w.id,w.app,w.work,w.title,w.open_name,w.open_key,w.due,w.created_at
    FROM jsonb_to_recordset(opened) AS o(app text,permissions jsonb,works jsonb,opens jsonb,attributes jsonb)
      JOIN public.app_work w ON w.app=o.app AND w.ended_at IS NULL
    WHERE o.works ? w.work AND o.opens ? w.open_name
      AND (w.for_people @> ARRAY[person] OR (o.permissions ? w.for_permission
        AND NOT EXISTS(SELECT FROM jsonb_each(w.where_values) f
          WHERE (o.attributes->f.key ?| ARRAY(SELECT jsonb_array_elements_text(f.value))) IS NOT TRUE)))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_waiting(text,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_waiting(text,jsonb) TO api_rw;
