ALTER TABLE "notification_setting" DROP CONSTRAINT "notification_setting_rule_channels";
--> statement-breakpoint
ALTER TABLE "notification_setting" ADD CONSTRAINT "notification_setting_rule_channels" CHECK (jsonb_typeof("notification_setting"."rule_channels")='object' and octet_length("notification_setting"."rule_channels"::text)<=65536 and not jsonb_path_exists("notification_setting"."rule_channels", 'strict $.keyvalue()?(((@."key" == "" || @."value".type() != "array") || @."value".size() > 3) || exists (@."value"[*]?(@.type() != "string" || (@ != "inbox" && @ != "email") && @ != "slack")))'::jsonpath));
--> statement-breakpoint
create or replace function public.notification_delivery_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare anchor public.notification_delivery; setting public.notification_setting; address text; items jsonb; reviewed_ids uuid[]; eligible_count bigint; current_revision bigint; observed timestamptz=clock_timestamp();
begin
  select revision into current_revision from public.access_state where id for share;
  select * into anchor from public.notification_delivery
    where batch_id=handle and status='sending' and allowed_ids is not null
      and attempted_at>observed-interval '10 seconds' for update;
  if not found then return null; end if;
  update public.notification_delivery set allowed_ids=null
    where notification_id=anchor.notification_id and channel=anchor.channel;
  select s.* into setting from public.notification n join public.notification_setting s on s.user_id=n.recipient_user_id
    where n.id=anchor.notification_id for share of s;
  if not found then return null; end if;
  select u.email into address from public."user" u where u.id=setting.user_id and not u.banned;
  if not found then return null; end if;
  setting.digest='off';
  if public.notification_due(setting,observed)<>observed then return null; end if;
  -- Keep the same bounded group that the API considered for authorization.
  select array(select notification_id from public.notification_delivery
    where batch_id=handle and status='sending' order by notification_id limit 16)
    into reviewed_ids;
  -- A digest may contain multiple rules. Recheck every item, including the
  -- anchor, and still release the other items if the anchor was muted.
  update public.notification_delivery d set status='failed',reason='channel_disabled',review_pending=false,allowed_ids=null
    from public.notification n where n.id=d.notification_id and d.batch_id=handle and d.status='sending'
      and not (coalesce(setting.rule_channels->n.rule,to_jsonb(setting.channels)) ? d.channel);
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
    from public.notification_delivery d
    join public.notification n on n.id=d.notification_id
    left join (
      select id from public.catalog_sync where status='passed' order by started_at desc,id desc limit 1
    ) published_catalog on true
    where d.batch_id=handle and d.status='sending' and d.notification_id=any(reviewed_ids);
  if items is null then return null; end if;
  select count(*) into eligible_count from public.notification_delivery
    where batch_id=handle and status='sending';
  return jsonb_build_object('email',address,'channel',anchor.channel,'items',items,'count',eligible_count);
end $$;
