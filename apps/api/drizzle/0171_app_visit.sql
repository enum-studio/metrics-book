CREATE TABLE "app_visit" (
	"person_id" text NOT NULL,
	"app" text NOT NULL,
	"id" uuid NOT NULL,
	"part" text NOT NULL,
	"permissions_digest" "bytea" NOT NULL,
	"session_id" text,
	"opened_at" timestamp with time zone NOT NULL,
	CONSTRAINT "app_visit_pk" PRIMARY KEY("person_id","app","id","part"),
	CONSTRAINT "app_visit_app_check" CHECK ("app_visit"."app" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "app_visit_part_check" CHECK ("app_visit"."part" ~ '^([a-z][a-z0-9_]{0,62})?$'),
	CONSTRAINT "app_visit_digest_check" CHECK (octet_length("app_visit"."permissions_digest") = 32),
	CONSTRAINT "app_visit_opened_check" CHECK (isfinite("app_visit"."opened_at"))
);
--> statement-breakpoint
ALTER TABLE "app_visit" ADD CONSTRAINT "app_visit_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_visit_opened_idx" ON "app_visit" USING btree ("opened_at");--> statement-breakpoint
-- Nobody reads or writes it but the functions below. Its rows are in no backup: a visit is
-- over long before a restore, and the audit holds what it came to.
REVOKE ALL ON TABLE public.app_visit FROM PUBLIC, backup_reader;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.app_visit TO backup_reader;
--> statement-breakpoint
-- Says that a person's token for this visit is about to be signed. The api decided what they
-- hold. The first of a visit leaves the audit row that they opened the app, and one that
-- holds something else than the last leaves another, each in the transaction of the visit's
-- own row: neither is there without the other, and the api signs nothing when this fails.
-- The visit's id is the browser's own word. So the same id from another session of the
-- person opens the app again, and so does any id a day after it was opened: one that is
-- used again hides no opening for longer.
CREATE FUNCTION public.app_visit_record(person text,person_roles text[],client text,session text,request uuid,
  app_name text,visit uuid,part_name text,held text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE known public.app_visit; observed timestamptz; digest bytea; happened text;
BEGIN
  IF array_position(held,NULL) IS NOT NULL OR held IS NULL THEN
    RAISE null_value_not_allowed USING MESSAGE='A visit needs the permissions that are held';
  END IF;
  -- The same permissions in another order are no change.
  digest=sha256(convert_to(to_jsonb(ARRAY(SELECT DISTINCT p COLLATE "C" FROM unnest(held) p ORDER BY 1))::text,'UTF8'));
  -- Two first tokens at once: the second waits here and then finds the visit.
  PERFORM pg_advisory_xact_lock(hashtextextended('app_visit:'||person||':'||app_name||':'||visit||':'||part_name,0));
  observed=clock_timestamp();
  SELECT * INTO known FROM public.app_visit v
    WHERE v.person_id=person AND v.app=app_name AND v.id=visit AND v.part=part_name;
  IF known.person_id IS NULL OR known.session_id IS DISTINCT FROM session
      OR known.opened_at<observed-interval '1 day' THEN
    happened='open_app';
  ELSIF known.permissions_digest<>digest THEN
    happened='app_permissions_changed';
    observed=known.opened_at;
  END IF;
  IF happened IS NOT NULL THEN
    INSERT INTO public.app_visit(person_id,app,id,part,permissions_digest,session_id,opened_at)
      VALUES(person,app_name,visit,part_name,digest,session,observed)
      ON CONFLICT(person_id,app,id,part) DO UPDATE SET permissions_digest=excluded.permissions_digest,
        session_id=excluded.session_id,opened_at=excluded.opened_at;
    INSERT INTO public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,
        action,resource_kind,resource_id,decision,status,reason)
      VALUES('person',person,person_roles,'browser',client,session,request,
        happened,'app',app_name,'allow','ok',
        jsonb_strip_nulls(jsonb_build_object('visit',visit,'part',nullif(part_name,''),'permissions',to_jsonb(held)))::text);
  END IF;
END $$;
--> statement-breakpoint
-- The retention job deletes the visits that were opened over a day ago, each night. One that
-- is still open then counts as opened again at its next token, as it would with its row.
CREATE FUNCTION public.app_visit_prune() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH gone AS (DELETE FROM public.app_visit WHERE opened_at<clock_timestamp()-interval '1 day' RETURNING 1)
  SELECT count(*)::integer FROM gone
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_visit_record(text,text[],text,text,uuid,text,uuid,text,text[]) FROM public;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_visit_prune() FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_visit_record(text,text[],text,text,uuid,text,uuid,text,text[]) TO api_rw;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_visit_prune() TO jobs_rw;
