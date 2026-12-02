ALTER TABLE "notification" ADD COLUMN "semantic_source_digest" text;
--> statement-breakpoint
UPDATE public.notification SET catalog_sync_id=null WHERE catalog_sync_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_source_proof" CHECK ("notification"."catalog_sync_id" is null or ("notification"."semantic_source_digest" is not null and "notification"."semantic_source_digest" ~ '^[a-f0-9]{64}$'));
--> statement-breakpoint
create or replace function public.notification_apply(check_id uuid,recipient text,item jsonb) returns uuid
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result uuid; generation uuid;
begin
  if not exists(select from public.alert_check where id=check_id and status='pending') then raise insufficient_privilege; end if;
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
  insert into public.notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,follow_up,catalog_sync_id,semantic_source_digest)
    values(recipient,item->>'rule',item->>'severity',item->>'metric',(item->>'period')::date,item->'group',
      (item->>'value')::numeric,(item->>'change')::numeric,(item->>'withheld')::boolean,item->>'link',null,
      generation,item->>'semantic_source_digest')
    on conflict on constraint notification_once do nothing returning id into result;
  if result is not null then
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,request_id,action,resource_kind,resource_id,decision,status)
      values('person',recipient,'{}','alert_check',check_id::text,check_id,'notify','notification',result::text,'allow','ok');
  end if;
  return result;
end $$;
--> statement-breakpoint
create or replace function public.notification_delivery_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare anchor public.notification_delivery; address text; items jsonb; current_revision bigint; observed timestamptz=clock_timestamp();
begin
  select revision into current_revision from public.access_state where id for share;
  select * into anchor from public.notification_delivery
    where batch_id=handle and status='sending' and allowed_ids is not null
      and attempted_at>observed-interval '10 seconds' for update;
  if not found then return null; end if;
  update public.notification_delivery set allowed_ids=null
    where notification_id=anchor.notification_id and channel=anchor.channel;
  select u.email into address from public.notification n join public."user" u on n.recipient_user_id=u.id
    join public.notification_setting s on s.user_id=u.id where n.id=anchor.notification_id and not u.banned
    and anchor.channel=any(s.channels) and public.notification_due(
      row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour)::public.notification_setting,observed)=observed;
  if not found then return null; end if;
  select jsonb_agg(
    case when n.catalog_sync_id=published_catalog.id and anchor.access_revision=current_revision and not n.withheld and n.id=any(anchor.allowed_ids)
      and exists (
        select from public.catalog_node m
        join public.catalog_node ds on ds.id='dataset:'||m.dataset and ds.kind='dataset'
        where m.id='metric:'||n.metric and m.kind='metric' and ds.attrs->>'semantic_source_digest'=n.semantic_source_digest
          and not exists (
            select from unnest(array_prepend(m.dataset,m.datasets)) dep(name)
            left join public.catalog_node p on p.id='dataset:'||dep.name and p.kind='dataset'
            where p.attrs->'row_scoped' is distinct from 'false'::jsonb
          )
      )
      and octet_length(n.rule)+octet_length(n.metric)+octet_length(n.link)+octet_length(n."group"::text)
        +coalesce(octet_length(n.value::text),0)+coalesce(octet_length(n.change::text),0)<=2000
    then jsonb_build_object('rule',n.rule,'severity',n.severity,'metric',n.metric,'period',n.period,
      'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',false,'link',n.link)
    else jsonb_build_object('withheld',true,'link',case when octet_length(n.link)<=512 then n.link else '/inbox' end)
    end order by n.id) into items
    from (select notification_id from public.notification_delivery
      where batch_id=handle and status='sending' order by notification_id limit 16) d
    join public.notification n on n.id=d.notification_id
    left join (
      select id from public.catalog_sync where status='passed' order by started_at desc,id desc limit 1
    ) published_catalog on true;
  return jsonb_build_object('email',address,'channel',anchor.channel,'items',items);
end $$;
