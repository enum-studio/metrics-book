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
--> statement-breakpoint
create or replace function public.notification_delivery_take() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare first_delivery public.notification_delivery; recipient text; handle uuid=gen_random_uuid(); claimed bigint;
  observed timestamptz=clock_timestamp(); setting public.notification_setting;
begin
  -- The dispatcher serializes this lane; a transaction lock also prevents two consumers.
  if not pg_try_advisory_xact_lock(hashtextextended('notification_delivery',0)) then return null; end if;
  update public.notification_delivery set status='failed',reason='sender_failed',review_pending=false,allowed_ids=null
    where status='sending' and attempted_at<observed-interval '1 minute';
  update public.notification_delivery d set status='failed',reason='channel_disabled'
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and s.user_id=n.recipient_user_id and d.status='pending' and not (coalesce(s.rule_channels->n.rule,to_jsonb(s.channels)) ? d.channel);
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n join public."user" u on u.id=n.recipient_user_id
    where d.notification_id=n.id and d.status='pending' and u.banned;
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n where d.notification_id=n.id and d.status='pending'
      and n.personal_rule_id is not null and not exists (
        select from public.personal_alert_rule p where p.id=n.personal_rule_id and p.user_id=n.recipient_user_id
      and p.enabled and p.revision=n.personal_alert_revision
      );
  -- A delayed scan must respect quiet hours at send time, not just enqueue time.
  update public.notification_delivery d set due_at=public.notification_due(
    row(s.user_id,s.channels,s.timezone,s.quiet_start,s.quiet_end,'off',s.digest_hour,s.rule_channels)::public.notification_setting,observed)
    from public.notification n,public.notification_setting s
    where d.notification_id=n.id and n.recipient_user_id=s.user_id and d.status='pending'
      and d.due_at<=observed and s.quiet_start is not null;
  -- A daily attempt consumes today's slot even if the sender fails or crashes.
  -- Historical batch keys are scheduling dates, not separate recovery messages.
  with attempted_today as materialized (
    select distinct n.recipient_user_id, d.channel
    from public.notification_delivery d
      join public.notification n on n.id=d.notification_id
      join public.notification_setting s on s.user_id=n.recipient_user_id
    where s.digest='daily' and d.attempted_at is not null
      and d.reason is distinct from 'channel_disabled'
      and d.batch_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      and (d.attempted_at at time zone s.timezone)::date=(observed at time zone s.timezone)::date
  )
  update public.notification_delivery d set due_at=public.notification_due(s,
    ((date_trunc('day',observed at time zone s.timezone)+interval '1 day')
      at time zone s.timezone)-interval '1 microsecond')
    from public.notification n join public.notification_setting s on s.user_id=n.recipient_user_id
      join attempted_today a on a.recipient_user_id=s.user_id
    where d.notification_id=n.id and d.channel=a.channel and d.status='pending' and d.due_at<=observed;
  select d.* into first_delivery from public.notification_delivery d where d.status='pending' and d.due_at<=observed
    order by d.due_at,d.notification_id for update skip locked limit 1;
  if not found then return null; end if;
  select n.recipient_user_id into recipient from public.notification n join public."user" u on u.id=n.recipient_user_id
    where n.id=first_delivery.notification_id and not u.banned;
  if recipient is null then
    update public.notification_delivery set status='failed',reason='recipient_unavailable' where notification_id=first_delivery.notification_id and channel=first_delivery.channel;
    return null;
  end if;
  select * into setting from public.notification_setting where user_id=recipient;
  update public.notification_delivery d set status='sending',attempted_at=observed,batch_id=handle,
    review_pending=(d.notification_id=first_delivery.notification_id),
    access_revision=case when d.notification_id=first_delivery.notification_id then
      (select revision from public.access_state where id) end,
    batch_key=case when setting.digest='daily' then (observed at time zone setting.timezone)::date::text else d.batch_key end
    from public.notification n where d.notification_id=n.id and d.status='pending' and d.channel=first_delivery.channel
      and (setting.digest='daily' or d.batch_key=first_delivery.batch_key) and n.recipient_user_id=recipient and d.due_at<=observed;
  get diagnostics claimed=row_count;
  return jsonb_build_object('batch_id',handle,'count',claimed);
end $$;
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
  -- Lock the definitions before settings so a concurrent pause or delete
  -- either precedes release or waits until this batch has consumed authority.
  perform from public.personal_alert_rule p
    join public.notification n on p.id=n.personal_rule_id
    join public.notification_delivery d on d.notification_id=n.id
    where d.batch_id=handle and d.status='sending'
    order by p.id for share of p;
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
  -- A personal alert outside the review window must wait for a fresh
  -- review. Leave it queued for the next digest rather than sending a
  -- link or adding to today's count without a recipient decision.
  update public.notification_delivery d set status='pending',attempted_at=null,
    batch_id=null,review_pending=false,allowed_ids=null,access_revision=null
    from public.notification n join public.personal_alert_rule p
      on p.id=n.personal_rule_id and p.user_id=n.recipient_user_id
        and p.enabled and p.revision=n.personal_alert_revision
    where d.notification_id=n.id and d.batch_id=handle and d.status='sending'
      and not (n.id=any(reviewed_ids));
  -- A personal alert requires a current entitlement and source even for a
  -- link-only payload. Reject and count from the same catalog snapshot.
  with published_catalog as (
    select id from public.catalog_sync
      where status='passed' order by started_at desc,id desc limit 1
  ), rejected_personal as (
    update public.notification_delivery d
      set status='failed',reason='recipient_unavailable',review_pending=false,allowed_ids=null
      from public.notification n
      where n.id=d.notification_id and d.batch_id=handle and d.status='sending'
        and n.personal_rule_id is not null and (
          anchor.access_revision is distinct from current_revision
          or not (n.id=any(anchor.allowed_ids))
          or not exists (
            select from public.personal_alert_rule p where p.id=n.personal_rule_id
              and p.user_id=n.recipient_user_id and p.enabled and p.revision=n.personal_alert_revision
          )
          or not exists (
            select from published_catalog c
              join public.catalog_node m on m.id='metric:'||n.metric and m.kind='metric'
              join public.catalog_node ds on ds.id='dataset:'||m.dataset and ds.kind='dataset'
              where c.id=n.catalog_sync_id and ds.attrs->>'semantic_source_digest'=n.semantic_source_digest
          )
        )
      returning d.notification_id
  )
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
      and octet_length(coalesce(n.personal_alert_label,n.rule))+octet_length(n.metric)+octet_length(n.link)+octet_length(n."group"::text)
        +coalesce(octet_length(n.value::text),0)+coalesce(octet_length(n.change::text),0)<=2000
    then jsonb_build_object('rule',coalesce(n.personal_alert_label,n.rule),'severity',n.severity,'metric',n.metric,'period',n.period,
      'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',false,'link',n.link)
    else jsonb_build_object('withheld',true,'link',case when octet_length(n.link)<=512 then n.link else '/inbox' end)
    end order by n.id) filter (where d.notification_id=any(reviewed_ids)),
    count(*) into items,eligible_count
    from public.notification_delivery d
    join public.notification n on n.id=d.notification_id
    left join published_catalog on true
    where d.batch_id=handle and d.status='sending'
      and not exists (select from rejected_personal r where r.notification_id=d.notification_id);
  if eligible_count=0 then return null; end if;
  -- Events outside the reviewed window contribute to the count only.
  return jsonb_build_object('email',address,'channel',anchor.channel,
    'items',coalesce(items,'[]'::jsonb),'count',eligible_count);
end $$;

--> statement-breakpoint
update public.notification_delivery d set status='failed',reason='recipient_unavailable',review_pending=false,allowed_ids=null
  from public.notification n where d.notification_id=n.id and n.team_rule_id is not null and d.status in ('pending','sending');
update public.notification set inbox_visible=false where team_rule_id is not null;
delete from public.alert_check where team_rule_id is not null;
drop trigger team_alert_editor_identity_departure on public."user";
drop trigger team_alert_editor_departure on public.access_assignment;
set local role access_owner;
drop function public.team_alert_editor_departure();
drop function public.alert_editors_apply(text,text,text,text,uuid,jsonb);
reset role;
drop function public.team_alert_apply(text,text,text,text,uuid,jsonb);
drop function public.team_alert_mute_apply(text,text,text,text,uuid,uuid,boolean);
alter table public.alert_check drop constraint alert_check_source;
alter table public.alert_check drop column team_rule_id;
alter table public.alert_check add constraint alert_check_source check ((run_id is null)<>(personal_rule_id is null));
alter table public.notification drop constraint notification_team_scope;
alter table public.notification drop column team_rule_id,drop column team_alert_label,drop column team_alert_revision,drop column team_role;
drop table public.team_alert_mute,public.team_alert_change,public.team_alert_editor,public.team_alert_editor_set;
drop function public.team_alert_snapshot(public.team_alert_rule);
drop function public.team_alert_people(text[]);
drop function public.team_alert_action(jsonb,jsonb);
drop table public.team_alert_rule;
drop function public.team_alert_rule_guard();
drop function public.team_alert_rule_enqueue();
drop function public.team_alert_editor_cap();

set local role access_owner;
revoke execute on function public.access_person(text) from migrator;
reset role;
