-- Reverses 0165. What waits is lost with its table: after going up again an app sets its
-- open work once more, as its own server knows it. Messages about work go too.
create or replace function public.notification_queue(target uuid, enabled text[]) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare setting public.notification_setting; due timestamptz; observed timestamptz=clock_timestamp(); recipient text; rule_name text; wanted jsonb;
begin
  if target is null then return null; end if;
  select recipient_user_id,rule into strict recipient,rule_name from public.notification where id=target;
  select * into setting from public.notification_setting where user_id=recipient for share;
  if not found then
    setting.channels=array['inbox']; setting.timezone='UTC'; setting.digest='off'; setting.digest_hour=8;
  end if;
  wanted=coalesce(setting.rule_channels->rule_name,to_jsonb(setting.channels));
  -- Both inbox visibility and the provider queue record the choice at creation.
  update public.notification set inbox_visible=(wanted ? 'inbox') where id=target;
  due=public.notification_due(setting,observed);
  insert into public.notification_delivery(notification_id,channel,status,reason,due_at,batch_key,attempted_at)
    select target,channel,case when channel='inbox' then 'done' else 'pending' end,
      case when channel='inbox' then 'ok' end,case when channel='inbox' then observed else due end,
      case when setting.digest='daily' then (due at time zone setting.timezone)::date::text else target::text end,
      case when channel='inbox' then observed end
    from (select distinct jsonb_array_elements_text(wanted) as channel) c
    where channel='inbox' or channel=any(enabled) on conflict do nothing;
  perform pg_notify('notification_delivery','');
  return target;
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
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n where d.notification_id=n.id and d.status='pending' and n.team_rule_id is not null
      and not exists(select from public.team_alert_rule r where r.id=n.team_rule_id and r.enabled and r.revision=n.team_alert_revision
        and public.access_person(n.recipient_user_id)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=n.recipient_user_id));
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
create or replace function public.notification_delivery_approve(handle uuid, permitted uuid[]) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  -- NULL abandons a failed policy or audit decision. An empty array approves links only.
  if cardinality(permitted)>16 or exists (
    select id from unnest(permitted) id group by id having id is null or count(*)<>1
  ) or exists (
    select unnest(permitted) except select notification_id from (
      select notification_id from public.notification_delivery
      where batch_id=handle and status='sending' order by notification_id limit 16
    ) detail
  ) then raise exception 'notification authority outside batch'; end if;
  update public.notification_delivery set review_pending=false,allowed_ids=permitted
    where batch_id=handle and review_pending and status='sending'
      and attempted_at>clock_timestamp()-interval '10 seconds';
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
  perform from public.team_alert_rule r join public.notification n on r.id=n.team_rule_id
    join public.notification_delivery d on d.notification_id=n.id
    where d.batch_id=handle and d.status='sending' order by r.id for share of r;
  update public.notification_delivery d set status='failed',reason='recipient_unavailable',review_pending=false,allowed_ids=null
    from public.notification n where d.notification_id=n.id and d.batch_id=handle and d.status='sending' and n.team_rule_id is not null
      and not exists(select from public.team_alert_rule r where r.id=n.team_rule_id and r.enabled and r.revision=n.team_alert_revision
        and public.access_person(n.recipient_user_id)->'roles' ? r.role
        and not exists(select from public.team_alert_mute m where m.rule_id=r.id and m.user_id=n.recipient_user_id));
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
  update public.notification_delivery d set status='pending',attempted_at=null,batch_id=null,review_pending=false,allowed_ids=null,access_revision=null
    from public.notification n where d.notification_id=n.id and d.batch_id=handle and d.status='sending'
      and n.team_rule_id is not null and not (n.id=any(reviewed_ids));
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
        and (n.personal_rule_id is not null or n.team_rule_id is not null) and (
          anchor.access_revision is distinct from current_revision
          or (not (n.id=any(anchor.allowed_ids)) and (n.personal_rule_id is not null or not n.withheld))
          or (n.personal_rule_id is not null and not exists (
            select from public.personal_alert_rule p where p.id=n.personal_rule_id
              and p.user_id=n.recipient_user_id and p.enabled and p.revision=n.personal_alert_revision
          ))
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
    -- A question event shows its title, the resource's label and who it went
    -- to, only while the recipient was decided to see the question for this
    -- access revision. Never the question's or an answer's body.
    case when n.kind='question' and q.id is not null and anchor.access_revision=current_revision and n.id=any(anchor.allowed_ids)
      and octet_length(q.title)+octet_length(n.question_label)+octet_length(n.question_routed_to)+octet_length(n.link)<=2000
    then jsonb_build_object('kind','question','event',n.question_event,'title',q.title,'resource',n.question_label,
      'routed_to',n.question_routed_to,'withheld',false,'link',n.link)
    when n.catalog_sync_id=published_catalog.id and anchor.access_revision=current_revision and not n.withheld and n.id=any(anchor.allowed_ids)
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
      and octet_length(coalesce(n.team_alert_label,n.personal_alert_label,n.rule))+octet_length(n.metric)+octet_length(n.link)+octet_length(n."group"::text)
        +coalesce(octet_length(n.value::text),0)+coalesce(octet_length(n.change::text),0)<=2000
    then jsonb_build_object('rule',coalesce(n.team_alert_label,n.personal_alert_label,n.rule),'severity',n.severity,'metric',n.metric,'period',n.period,
      'group',n."group",'value',n.value::text,'change',n.change::text,'withheld',false,'link',n.link)
    else jsonb_build_object('withheld',true,'link',case when octet_length(n.link)<=512 then n.link else '/inbox' end)
    end order by n.id) filter (where d.notification_id=any(reviewed_ids)),
    count(*) into items,eligible_count
    from public.notification_delivery d
    join public.notification n on n.id=d.notification_id
    left join public.question q on q.id=n.question_id
    left join published_catalog on true
    where d.batch_id=handle and d.status='sending'
      and not exists (select from rejected_personal r where r.notification_id=d.notification_id);
  if eligible_count=0 then return null; end if;
  -- Events outside the reviewed window contribute to the count only.
  return jsonb_build_object('email',address,'channel',anchor.channel,
    'items',coalesce(items,'[]'::jsonb),'count',eligible_count);
end $$;
--> statement-breakpoint
DROP FUNCTION public.app_work_tell(uuid,boolean,text,text,text[],text[],integer,integer,uuid);
--> statement-breakpoint
DROP FUNCTION public.app_work_waiting(text,jsonb);
--> statement-breakpoint
DROP FUNCTION public.app_work_end(text,text,text);
--> statement-breakpoint
DROP FUNCTION public.app_work_set(text,text,text,text[],text,jsonb,text,text,text,date,integer);
--> statement-breakpoint
DELETE FROM public.notification WHERE kind='work';
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_work";
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_work_id_app_work_id_fk";
--> statement-breakpoint
DROP INDEX "notification_work_idx";
--> statement-breakpoint
ALTER TABLE "notification" DROP COLUMN "work_label";
--> statement-breakpoint
ALTER TABLE "notification" DROP COLUMN "work_id";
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
      and cardinality("notification"."unmasked_tags")=0));
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind" in ('alert','delivery') and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text));
--> statement-breakpoint
DELETE FROM public.query_rate WHERE bucket='app_work_message';
--> statement-breakpoint
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";
--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview','chain_start','action'));
--> statement-breakpoint
DROP TABLE public.app_work;
