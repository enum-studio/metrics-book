ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify'));
--> statement-breakpoint
-- A merged build closes the docs gaps its commit names with
-- `Answers-question: <id>` (docs/decisions/saved_usage_questions.md, Routing
-- and answers). jobs_rw runs it and holds nothing else on question: it closes
-- only requested gaps, records the commit as their closer and writes one audit
-- row per closed question in the same transaction. A commit that is not 7 to
-- 64 lowercase hex characters fails question_docs_closed_by_check.
create function public.question_docs_close_by_commit(ids uuid[], commit text) returns integer
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  closed integer;
  request uuid := pg_catalog.gen_random_uuid();
begin
  if ids is null or pg_catalog.cardinality(ids) > 1000 then
    raise exception 'Name at most 1000 questions'
      using errcode='22023';
  end if;
  with done as (
    update public.question q set docs_state='closed', docs_closed_by='commit:' || commit, updated_at=pg_catalog.now()
    where q.id=any(ids) and q.docs_state='requested'
    returning q.id
  ), audited as (
    insert into public.audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,reason)
    select 'service_account','jobs','api',request,'docs_close','question',done.id::text,'allow','ok','commit:' || commit from done
    returning 1
  )
  select count(*)::integer into closed from audited;
  return closed;
end $$;
--> statement-breakpoint
revoke all on function public.question_docs_close_by_commit(uuid[], text) from public;
--> statement-breakpoint
grant execute on function public.question_docs_close_by_commit(uuid[], text) to jobs_rw;
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";--> statement-breakpoint
ALTER TABLE "notification" ALTER COLUMN "severity" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notification" ALTER COLUMN "metric" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notification" ALTER COLUMN "period" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "kind" text DEFAULT 'alert' NOT NULL;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "question_id" uuid;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "question_event" text;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "question_label" text;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "question_routed_to" text;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_question_id_question_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."question"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_question_idx" ON "notification" USING btree ("question_id");--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_kind" CHECK (("notification"."kind"='alert' and "notification"."severity" is not null and "notification"."metric" is not null and "notification"."period" is not null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null)
      or ("notification"."kind"='question' and "notification"."question_id" is not null and "notification"."question_event" in ('asked','answered','verified')
      and "notification"."rule"='question:'||"notification"."question_event" and "notification"."severity" is null and "notification"."metric" is null and "notification"."period" is null
      and "notification"."value" is null and "notification"."change" is null and "notification"."group"='{}'::jsonb and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null
      and cardinality("notification"."unmasked_tags")=0
      and char_length("notification"."question_label") >= 1 and char_length("notification"."question_label") <= 200 and "notification"."question_label" !~ '[[:cntrl:]]'
      and char_length("notification"."question_routed_to") >= 1 and char_length("notification"."question_routed_to") <= 200 and "notification"."question_routed_to" !~ '[[:cntrl:]]'));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind"='alert' and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text));
--> statement-breakpoint
-- Question events reach the inbox and the person's channels through the alert
-- delivery path (docs/decisions/saved_usage_questions.md, Question
-- notifications). The api names the recipients it decided may see the
-- question, in the same transaction as the question write, so a rolled-back
-- write notifies nobody. The actor never notifies themself, and a banned
-- person gets nothing. Each row is queued under the person's choice for its
-- rule (`question:asked`, `question:answered`, `question:verified`).
create function public.notification_question(target uuid, event text, recipients text[], actor text,
  label text, routed text, enabled text[], actor_via text, request uuid) returns integer
language plpgsql security definer set search_path=pg_catalog,public as $$
declare created uuid; recipient text; total integer=0;
begin
  if recipients is null or pg_catalog.cardinality(recipients) > 500 then
    raise exception 'Name at most 500 recipients' using errcode='22023';
  end if;
  for recipient in
    select distinct r.id from unnest(recipients) r(id) join public."user" u on u.id=r.id
      where not coalesce(u.banned,false) and r.id is distinct from actor order by r.id
  loop
    insert into public.notification(recipient_user_id,kind,rule,question_id,question_event,question_label,question_routed_to,"group",withheld,link)
      values(recipient,'question','question:'||event,target,event,label,routed,'{}'::jsonb,false,'/questions/'||target::text)
      returning id into created;
    perform public.notification_queue(created,enabled);
    insert into public.audit_event(principal_kind,principal_id,roles,via,request_id,action,resource_kind,resource_id,decision,status)
      values('person',recipient,'{}',actor_via,request,'notify','notification',created::text,'allow','ok');
    total=total+1;
  end loop;
  return total;
end $$;
--> statement-breakpoint
revoke all on function public.notification_question(uuid,text,text[],text,text,text,text[],text,uuid) from public;
--> statement-breakpoint
grant execute on function public.notification_question(uuid,text,text[],text,text,text,text[],text,uuid) to api_rw;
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
