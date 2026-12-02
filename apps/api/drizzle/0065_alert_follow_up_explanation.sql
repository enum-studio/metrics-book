ALTER TABLE "alert_follow_up" ADD COLUMN "annotation_id" uuid;--> statement-breakpoint
ALTER TABLE "alert_follow_up" ADD CONSTRAINT "alert_follow_up_annotation_id_record_id_fk" FOREIGN KEY ("annotation_id") REFERENCES "public"."record"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb)
  RENAME TO record_apply_unchecked;
REVOKE EXECUTE ON FUNCTION public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) FROM api_rw;
--> statement-breakpoint
CREATE FUNCTION public.record_apply(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF decision='allow' AND operation IN ('edit','hide') AND EXISTS (
    SELECT FROM public.alert_follow_up f JOIN public.record r ON r.id=f.record_id
    WHERE r.id=target_id AND r.type=type_name
  ) THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.follow_up_action_required','field','id',
      'value',target_id,'rule','a declared explanation action for an alert follow-up'));
  END IF;
  RETURN public.record_apply_unchecked(principal_kind,principal_id,principal_roles,channel,client,
    credential_kind,credential_id,request,decision,operation,type_name,target_id,target,fields);
END $$;
REVOKE ALL ON FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) FROM public;
GRANT EXECUTE ON FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) TO api_rw;
--> statement-breakpoint
CREATE FUNCTION public.alert_follow_up_explain(person_id text,person_roles text[],channel text,client text,
  session_id text,request uuid,follow_up_type text,follow_up_id uuid,annotation_type text,explanation jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  follow_up public.record;
  latest public.record_version;
  annotation jsonb;
  attachment jsonb;
BEGIN
  SELECT r.* INTO follow_up
  FROM public.record r
  WHERE r.id=follow_up_id AND r.type=follow_up_type
    AND EXISTS (SELECT FROM public.alert_follow_up f WHERE f.record_id=r.id AND f.annotation_id IS NULL)
  FOR UPDATE OF r;
  IF FOUND THEN
    SELECT * INTO latest FROM public.record_version v
    WHERE v.record_id=follow_up.id ORDER BY v.version DESC LIMIT 1;
  END IF;
  IF NOT FOUND OR latest.hidden OR latest.fields->>'status' IS DISTINCT FROM 'open'
    OR latest.fields->>'assignee' IS DISTINCT FROM person_id THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.record_unknown','field','id',
      'value',follow_up_id,'rule','the id of an open follow-up assigned to you'));
  END IF;

  SELECT t.attach INTO attachment FROM public.record_type t WHERE t.name=annotation_type;
  IF attachment IS NULL OR annotation_type=follow_up_type THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.target_invalid','field','type',
      'value',annotation_type,'rule','a separate metric annotation type'));
  END IF;
  IF jsonb_typeof(explanation->'text') IS DISTINCT FROM 'string' OR explanation->>'text' !~ '[^[:space:]]' THEN
    PERFORM public.record_refuse(jsonb_build_object('code','records.field_required','field','text',
      'value',null,'rule','a nonempty explanation'));
  END IF;

  annotation=public.record_apply_unchecked('person',person_id,person_roles,channel,client,'session',session_id,
    request,'allow','create',annotation_type,null,
    jsonb_build_object('attach_metric',follow_up.attach_metric,'attach_from',follow_up.attach_from,
      'attach_to',CASE WHEN attachment->>'date'='range' THEN follow_up.attach_from END),explanation);
  UPDATE public.alert_follow_up f SET annotation_id=(annotation->>'id')::uuid WHERE f.record_id=follow_up.id;
  RETURN public.record_apply_unchecked('person',person_id,person_roles,channel,client,'session',session_id,
    request,'allow','edit',follow_up_type,follow_up.id,null,latest.fields||'{"status":"done"}'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.alert_follow_up_explain(text,text[],text,text,text,uuid,text,uuid,text,jsonb) FROM public;
GRANT EXECUTE ON FUNCTION public.alert_follow_up_explain(text,text[],text,text,text,uuid,text,uuid,text,jsonb) TO api_rw;
