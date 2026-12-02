DROP FUNCTION public.alert_follow_up_explain(text,text[],text,text,text,uuid,text,uuid,text,jsonb);
--> statement-breakpoint
DROP FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb);
ALTER FUNCTION public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb)
  RENAME TO record_apply;
GRANT EXECUTE ON FUNCTION public.record_apply(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb) TO api_rw;
--> statement-breakpoint
ALTER TABLE "alert_follow_up" DROP COLUMN "annotation_id";
