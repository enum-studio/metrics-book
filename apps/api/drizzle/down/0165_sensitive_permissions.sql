-- Reverses 0165. The older api tells nobody who gains a sensitive permission and lets an
-- administrator give one to themselves: this stops while the project declares one that a
-- role gives. What people hold stays with their roles, and the audit keeps every gain.
-- Held to the end, so no reading lands between the check and the drop.
lock table public.sensitive_role,public.sensitive_holder in access exclusive mode;
--> statement-breakpoint
do $$
begin
  if exists (select from public.sensitive_role) then
    raise exception 'the project has app permissions marked sensitive, which the older version does not guard: whoever gains one would be told to nobody. Take them out of apps/ and deploy that with this version first' using errcode='23514';
  end if;
end $$;
--> statement-breakpoint
DROP TRIGGER access_sensitive_follow ON public.access_assignment;
--> statement-breakpoint
DROP TRIGGER access_sensitive_follow ON public."user";
--> statement-breakpoint
DROP TRIGGER access_sensitive_follow_update ON public."user";
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO access_owner;
--> statement-breakpoint
SET LOCAL ROLE access_owner;
DROP FUNCTION public.access_sensitive_follow();
DROP FUNCTION public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb,jsonb);
DROP FUNCTION public.access_change_standing(text,text,text,text,uuid,jsonb);
DROP FUNCTION public.access_apply(text,text,text,text,uuid,jsonb);
DROP FUNCTION public.access_apply_answered(text,text,text,text,uuid,jsonb,jsonb);
DROP FUNCTION public.access_sensitive_change(jsonb,text,text,text,text,uuid,jsonb,jsonb);
DROP FUNCTION public.access_sensitive_gained(text,jsonb,jsonb,jsonb);
DROP FUNCTION public.access_change_before(text,jsonb);
DROP FUNCTION public.access_standing(text[],text);
DROP FUNCTION public.access_change_people(jsonb);
DROP FUNCTION public.access_sensitive_set(jsonb,boolean);
DROP FUNCTION public.access_sensitive_settle(text[],text,text);
DROP FUNCTION public.access_sensitive_tell(jsonb,text,text,text,text,text,uuid,text[]);
DROP FUNCTION public.access_sensitive_record(text[]);
DROP FUNCTION public.access_suspended_admins(text);
DROP FUNCTION public.access_other_admins(text);
REVOKE EXECUTE ON FUNCTION public.access_person(text,text,boolean,boolean,text[],boolean,boolean) FROM migrator;
ALTER FUNCTION public.access_apply_change(text,text,text,text,uuid,jsonb) RENAME TO access_apply;
GRANT EXECUTE ON FUNCTION public.access_apply(text,text,text,text,uuid,jsonb) TO api_rw;
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM access_owner;
--> statement-breakpoint
DROP FUNCTION public.access_admin_suspended_since(text);
--> statement-breakpoint
create or replace function public.access_audit_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if current_user <> 'access_owner' and (
    starts_with(new.action,'access_') or starts_with(new.action,'impersonation_') or new.principal_kind='system'
    or new.actor_person_id is not null or new.actor_session_id is not null or new.impersonation_id is not null
  ) then raise exception 'Reserved access evidence' using errcode='42501'; end if;
  -- The refusal definers run as access_owner and copy the caller's principal type
  -- into principal_kind, so the owner exemption above must not admit 'system' for them.
  if new.principal_kind='system' and new.action <> 'access_alert_editors_remove'
    then raise exception 'Reserved system evidence' using errcode='42501'; end if;
  if current_user <> 'migrator' and starts_with(new.action,'team_alert_') and new.action <> 'team_alert_decision'
    then raise exception 'Reserved team alert evidence' using errcode='42501'; end if;
  return new;
end $$;
--> statement-breakpoint
DROP TABLE public.sensitive_holder;
--> statement-breakpoint
DROP TABLE public.sensitive_role;
--> statement-breakpoint
REVOKE INSERT(recipient_user_id,kind,rule,"group",withheld,link) ON TABLE public.notification FROM access_owner;
--> statement-breakpoint
-- The older inbox cannot read these. The audit rows say the same.
DELETE FROM public.notification WHERE kind='access';
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK (("notification"."kind"='alert' and "notification"."severity" is not null and "notification"."metric" is not null and "notification"."period" is not null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null)
      or ("notification"."kind"='question' and "notification"."question_id" is not null and "notification"."question_event" in ('asked','answered','verified')
      and "notification"."rule"='question:'||"notification"."question_event" and "notification"."severity" is null and "notification"."metric" is null and "notification"."period" is null
      and "notification"."value" is null and "notification"."change" is null and "notification"."group"='{}'::jsonb and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null
      and cardinality("notification"."unmasked_tags")=0
      and char_length("notification"."question_label") >= 1 and char_length("notification"."question_label") <= 200 and "notification"."question_label" !~ '[[:cntrl:]]'
      and char_length("notification"."question_routed_to") >= 1 and char_length("notification"."question_routed_to") <= 200 and "notification"."question_routed_to" !~ '[[:cntrl:]]')
      or ("notification"."kind"='delivery' and "notification"."group" ?& array['alert','channel','reason'] and "notification"."group" - array['alert','channel','reason']='{}'::jsonb
      and "notification"."rule"='delivery:'||("notification"."group"->>'alert') and "notification"."metric" is not null and "notification"."period" is not null and "notification"."severity" is null
      and "notification"."value" is null and "notification"."change" is null and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null and "notification"."team_rule_id" is null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null
      and cardinality("notification"."unmasked_tags")=0)
      or ("notification"."kind"='work' and "notification"."rule" ~ '^work:[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}$' and not "notification"."inbox_visible"
      and "notification"."severity" is null and "notification"."metric" is null and "notification"."period" is null
      and "notification"."value" is null and "notification"."change" is null and "notification"."group"='{}'::jsonb and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null and "notification"."team_rule_id" is null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null
      and cardinality("notification"."unmasked_tags")=0));
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind" in ('alert','delivery') and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text)
      or ("notification"."kind"='work' and octet_length("notification"."link") <= 800 and "notification"."link" ~ '^/apps/[a-z][a-z0-9_]{0,62}(/[A-Za-z0-9._~%-]+)*([?][A-Za-z0-9._~%=&-]*)?$'
      and "notification"."link" !~ '/[.][.]?([/?]|$)'));
