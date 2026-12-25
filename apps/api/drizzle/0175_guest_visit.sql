CREATE UNIQUE INDEX "audit_event_guest_visit_uidx" ON "audit_event" USING btree ("principal_id","resource_id","reason") WHERE "audit_event"."principal_kind" = 'anonymous' and "audit_event"."action" = 'open_app' and "audit_event"."decision" = 'allow';
--> statement-breakpoint
-- Says that a token for a guest of an open demo is about to be signed: an anonymous visitor
-- with an id of their own, who has no user row, so app_visit keeps none of it. The audit row
-- itself says whether the visit is known: one for each visit and what is held in it, however
-- many tokens it asks for, and also where two ask at once. It is anonymous history, which
-- prune_anonymous_history deletes a day later. The api signs nothing when this fails.
CREATE FUNCTION public.app_visit_record_guest(guest uuid,guest_roles text[],request uuid,app_name text,visit uuid,held text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF guest IS NULL OR visit IS NULL OR held IS NULL OR array_position(held,NULL) IS NOT NULL THEN
    RAISE null_value_not_allowed USING MESSAGE='A guest''s visit needs their id, its own and the permissions that are held';
  END IF;
  IF app_name IS NULL OR app_name !~ '^[a-z][a-z0-9_]{0,62}$' THEN
    RAISE check_violation USING MESSAGE='A guest''s visit is of an app by its name';
  END IF;
  -- The same permissions in another order are the same text, and so the same visit.
  INSERT INTO public.audit_event(principal_kind,principal_id,roles,via,request_id,
      action,resource_kind,resource_id,decision,status,reason)
    VALUES('anonymous','guest:'||guest::text,guest_roles,'api',request,
      'open_app','app',app_name,'allow','ok',
      jsonb_build_object('visit',visit,'permissions',
        to_jsonb(ARRAY(SELECT DISTINCT p COLLATE "C" FROM unnest(held) p ORDER BY 1)))::text)
    ON CONFLICT(principal_id,resource_id,reason)
      WHERE principal_kind='anonymous' AND action='open_app' AND decision='allow' DO NOTHING;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_visit_record_guest(uuid,text[],uuid,text,uuid,text[]) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_visit_record_guest(uuid,text[],uuid,text,uuid,text[]) TO api_rw;
