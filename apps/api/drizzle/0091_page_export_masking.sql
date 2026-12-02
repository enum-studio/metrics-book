ALTER TABLE "query_result" DROP CONSTRAINT "query_result_masking_check";--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "unmasked_tags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "page_export" ADD COLUMN "masking" jsonb;--> statement-breakpoint
ALTER TABLE "page_export" ADD COLUMN "answers" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_masking" CHECK (("page_export"."masking" is null) = (cardinality("page_export"."answers") = 0) and ("page_export"."masking" is null or (jsonb_typeof("page_export"."masking") = 'object' and jsonb_typeof("page_export"."masking"->'unmasked') = 'array' and jsonb_typeof("page_export"."masking"->'masked') = 'array' and not jsonb_path_exists("page_export"."masking", '$."unmasked"[*]?(@.type() != "string")'::jsonpath) and not jsonb_path_exists("page_export"."masking", '$."masked"[*]?(@.type() != "string")'::jsonpath) and coalesce("page_export"."masking"->>'catalog', '') ~ '^([a-f0-9]{64})?$')));--> statement-breakpoint
ALTER TABLE "query_result" ADD CONSTRAINT "query_result_masking_check" CHECK ("query_result"."masking" is null or (jsonb_typeof("query_result"."masking") = 'object' and jsonb_typeof("query_result"."masking"->'unmasked') = 'array' and jsonb_typeof("query_result"."masking"->'masked') = 'array' and not jsonb_path_exists("query_result"."masking", '$."unmasked"[*]?(@.type() != "string")'::jsonpath) and not jsonb_path_exists("query_result"."masking", '$."masked"[*]?(@.type() != "string")'::jsonpath) and coalesce("query_result"."masking"->>'catalog', '') ~ '^[a-f0-9]{64}$'));--> statement-breakpoint
-- Every answer a page export's render stores is recorded on the export as it
-- is stored, with its masking decision folded into the export's: the tags any
-- answer shows in the clear, the tags any shows masked, and one catalog digest
-- only while every answer was decided on it. An answer evicted later stays
-- recorded, so the release of the file refuses instead of forgetting it.
create function public.page_export_answer() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare item jsonb := coalesce(new.masking,'{"unmasked":[],"masked":[],"catalog":""}'::jsonb);
begin
  update public.page_export e set
    answers=array_append(e.answers,new.id),
    masking=jsonb_build_object(
      'unmasked',(select coalesce(jsonb_agg(distinct tag order by tag),'[]'::jsonb) from (
        select jsonb_array_elements_text(coalesce(e.masking->'unmasked','[]'::jsonb))
        union select jsonb_array_elements_text(item->'unmasked')) t(tag)),
      'masked',(select coalesce(jsonb_agg(distinct tag order by tag),'[]'::jsonb) from (
        select jsonb_array_elements_text(coalesce(e.masking->'masked','[]'::jsonb))
        union select jsonb_array_elements_text(item->'masked')) t(tag)),
      'catalog',case
        when e.masking is null then coalesce(item->>'catalog','')
        when e.masking->>'catalog'=coalesce(item->>'catalog','') then e.masking->>'catalog'
        else '' end)
  where e.id=new.page_export_id;
  return null;
end $$;
revoke all on function public.page_export_answer() from public;
--> statement-breakpoint
create trigger page_export_answer after insert on public.query_result
  for each row when (new.page_export_id is not null) execute function public.page_export_answer();
--> statement-breakpoint
-- A notification keeps the policy tags it shows in the clear, so the inbox and
-- delivery decide them again for the recipient before showing its value.
create or replace function public.notification_apply(check_id uuid,recipient text,item jsonb) returns uuid
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result uuid; generation uuid; target uuid; personal public.personal_alert_rule;
begin
  if item->>'personal_rule_id' is not null then
    select r.* into personal from public.personal_alert_rule r
      join public."user" u on u.id=r.user_id
      where r.id=(item->>'personal_rule_id')::uuid and r.user_id=recipient
        and r.revision=(item->>'personal_alert_revision')::uuid and r.enabled
        and not u.banned and r.metric=item->>'metric' and r.severity=item->>'severity'
        and item->>'rule'='personal_'||replace(r.id::text,'-','')
      for share of r;
    if not found then return null; end if;
  elsif item->>'rule' ~ '^personal_[0-9a-f]{32}$' then
    return null;
  end if;
  select personal_rule_id into target from public.alert_check where id=check_id and status='pending'
    and (personal.id is null or split_part(personal.metric,'.',1)=any(datasets));
  if not found then raise insufficient_privilege; end if;
  if target is not null and target is distinct from personal.id then return null; end if;
  select c.id into generation from (
    select id from public.catalog_sync where status='passed' order by started_at desc,id desc limit 1
  ) c join public.catalog_node n on n.id='metric:'||(item->>'metric') and n.kind='metric'
  join public.catalog_node d on d.id='dataset:'||n.dataset and d.kind='dataset'
    where c.id=(item->>'catalog_sync_id')::uuid and d.attrs->>'semantic_source_digest' ~ '^[0-9a-f]{64}$'
      and d.attrs->>'semantic_source_digest'=item->>'semantic_source_digest'
      and (d.attrs->'row_scoped'='false'::jsonb or (
        d.attrs->'row_scoped'='true'::jsonb and (item->>'withheld')::boolean
        and item->>'row_scope_subject'=recipient
      ))
      and not exists (
        select from unnest(n.datasets) dep(name)
        left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
        where dep.name<>n.dataset and p.attrs->'row_scoped' is distinct from 'false'::jsonb
      );
  if generation is null then return null; end if;
  insert into public.notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,follow_up,catalog_sync_id,semantic_source_digest,personal_rule_id,personal_alert_label,personal_alert_revision,unmasked_tags)
    values(recipient,item->>'rule',item->>'severity',item->>'metric',(item->>'period')::date,item->'group',
      (item->>'value')::numeric,(item->>'change')::numeric,(item->>'withheld')::boolean,item->>'link',null,
      generation,item->>'semantic_source_digest',personal.id,personal.label,personal.revision,
      array(select distinct tag from jsonb_array_elements_text(coalesce(item->'unmasked_tags','[]'::jsonb)) tag order by tag))
    on conflict on constraint notification_once do nothing returning id into result;
  if result is not null then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,request_id,action,resource_kind,resource_id,decision,status)
      values('person',recipient,'{}','alert_check',check_id::text,check_id,'notify','notification',result::text,'allow','ok');
  end if;
  return result;
end $$;
