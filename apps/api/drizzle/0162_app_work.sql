CREATE TABLE "app_work" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app" text NOT NULL,
	"work" text NOT NULL,
	"key" text NOT NULL,
	"for_people" text[],
	"for_permission" text,
	"where_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"title" text NOT NULL,
	"open_name" text NOT NULL,
	"open_key" text,
	"due" date,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "app_work_names_check" CHECK ("app_work"."app" ~ '^[a-z][a-z0-9_]{0,62}$' and "app_work"."work" ~ '^[a-z][a-z0-9_]{0,62}$' and "app_work"."open_name" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "app_work_key_check" CHECK (char_length("app_work"."key") >= 1 and char_length("app_work"."key") <= 200 and "app_work"."key" !~ '[[:cntrl:]]'),
	CONSTRAINT "app_work_title_check" CHECK (char_length("app_work"."title") >= 1 and char_length("app_work"."title") <= 140 and "app_work"."title" !~ '[[:cntrl:]]' and "app_work"."title" !~* '://|www[.]'),
	CONSTRAINT "app_work_open_key_check" CHECK ("app_work"."open_key" is null or (char_length("app_work"."open_key") >= 1 and char_length("app_work"."open_key") <= 200 and "app_work"."open_key" !~ '[[:cntrl:]]')),
	CONSTRAINT "app_work_for_check" CHECK (("app_work"."for_people" is null) <> ("app_work"."for_permission" is null)),
	CONSTRAINT "app_work_people_check" CHECK ("app_work"."for_people" is null or (cardinality("app_work"."for_people") >= 1 and cardinality("app_work"."for_people") <= 50 and array_position("app_work"."for_people", null) is null)),
	CONSTRAINT "app_work_where_check" CHECK (jsonb_typeof("app_work"."where_values") = 'object' and octet_length("app_work"."where_values"::text) <= 2048 and ("app_work"."for_permission" is not null or "app_work"."where_values" = '{}'::jsonb)),
	CONSTRAINT "app_work_due_check" CHECK ("app_work"."due" is null or isfinite("app_work"."due"))
);
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";--> statement-breakpoint
ALTER TABLE "query_rate" DROP CONSTRAINT "query_rate_bucket_check";--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "work_id" uuid;--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "work_label" text;--> statement-breakpoint
CREATE UNIQUE INDEX "app_work_open_idx" ON "app_work" USING btree ("app","work","key") WHERE "app_work"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "app_work_permission_idx" ON "app_work" USING btree ("app","for_permission") WHERE "app_work"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "app_work_people_idx" ON "app_work" USING gin ("for_people") WHERE "app_work"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "app_work_ended_idx" ON "app_work" USING btree ("ended_at") WHERE "app_work"."ended_at" is not null;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_work_id_app_work_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."app_work"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_work_idx" ON "notification" USING btree ("work_id");--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_work" CHECK (("notification"."kind"='work')=("notification"."work_id" is not null) and ("notification"."kind"='work')=("notification"."work_label" is not null)
      and ("notification"."work_label" is null or (char_length("notification"."work_label") >= 1 and char_length("notification"."work_label") <= 200 and "notification"."work_label" !~ '[[:cntrl:]]')));--> statement-breakpoint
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
      and cardinality("notification"."unmasked_tags")=0));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind" in ('alert','delivery') and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text)
      or ("notification"."kind"='work' and octet_length("notification"."link") <= 800 and "notification"."link" ~ '^/apps/[a-z][a-z0-9_]{0,62}(/[A-Za-z0-9._~%-]+)*([?][A-Za-z0-9._~%=&-]*)?$'
      and "notification"."link" !~ '/[.][.]?([/?]|$)'));--> statement-breakpoint
ALTER TABLE "query_rate" ADD CONSTRAINT "query_rate_bucket_check" CHECK ("query_rate"."bucket" in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview','chain_start','action','app_work_message'));
--> statement-breakpoint
REVOKE ALL ON TABLE public.app_work FROM PUBLIC;
--> statement-breakpoint
-- In a backup, so what waited still waits after a restore.
GRANT SELECT ON TABLE public.app_work TO backup_reader;
--> statement-breakpoint
-- Sets a piece of work by the app's own key: an open one is updated, else one is made.
-- `created` tells the two apart. One lock for each app, so of two sets at once the second
-- counts the first: `most` holds. It also takes away what ended over 30 days ago.
CREATE FUNCTION public.app_work_set(app_name text,work_name text,work_key text,people text[],permission text,
  wanted jsonb,work_title text,opens_name text,opens_key text,due_on date,most integer)
RETURNS TABLE(id uuid,created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE held uuid; observed timestamptz;
BEGIN
  -- An attribute with no list of values would ask for nothing of anybody.
  IF jsonb_typeof(wanted) IS DISTINCT FROM 'object' OR EXISTS(SELECT FROM jsonb_each(wanted) w
      WHERE jsonb_typeof(w.value)<>'array' OR w.value='[]'::jsonb) THEN
    RAISE check_violation USING CONSTRAINT='app_work_where_check';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('app_work:'||app_name,0));
  -- The row before the time: the lane's claim waits on it, so a change stamped before a
  -- claim is committed when the api reads it, and a later one is stamped after the claim.
  PERFORM FROM public.app_work w WHERE w.app=app_name AND w.work=work_name AND w.key=work_key AND w.ended_at IS NULL
    FOR UPDATE;
  observed=clock_timestamp();
  DELETE FROM public.app_work w WHERE w.id IN (SELECT o.id FROM public.app_work o
    WHERE o.ended_at<observed-interval '30 days' ORDER BY o.ended_at LIMIT 100 FOR UPDATE SKIP LOCKED);
  UPDATE public.app_work w SET for_people=people,for_permission=permission,where_values=wanted,title=work_title,
      open_name=opens_name,open_key=opens_key,due=due_on,
      -- Saying the same again changes nothing, and drops no message already claimed.
      updated_at=CASE WHEN (w.for_people,w.for_permission,w.where_values,w.title,w.open_name,w.open_key,w.due)
        IS DISTINCT FROM (people,permission,wanted,work_title,opens_name,opens_key,due_on)
        THEN observed ELSE w.updated_at END
    WHERE w.app=app_name AND w.work=work_name AND w.key=work_key AND w.ended_at IS NULL
    RETURNING w.id INTO held;
  IF held IS NOT NULL THEN
    RETURN QUERY SELECT held,false;
    RETURN;
  END IF;
  -- Without a number there would be no limit.
  IF ((SELECT count(*) FROM public.app_work w WHERE w.app=app_name AND w.ended_at IS NULL)<most) IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='app_work_open_limit';
  END IF;
  INSERT INTO public.app_work(app,work,key,for_people,for_permission,where_values,title,open_name,open_key,due,
      created_at,updated_at)
    VALUES(app_name,work_name,work_key,people,permission,wanted,work_title,opens_name,opens_key,due_on,observed,observed)
    RETURNING app_work.id INTO held;
  RETURN QUERY SELECT held,true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_set(text,text,text,text[],text,jsonb,text,text,text,date,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_set(text,text,text,text[],text,jsonb,text,text,text,date,integer) TO api_rw;
--> statement-breakpoint
-- Ends a piece. One that is not open is left as it is, and nothing says so.
CREATE FUNCTION public.app_work_end(app_name text,work_name text,work_key text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.app_work w SET ended_at=clock_timestamp()
    WHERE w.app=app_name AND w.work=work_name AND w.key=work_key AND w.ended_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_end(text,text,text) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_end(text,text,text) TO api_rw;
--> statement-breakpoint
-- What waits for one person. `opened` says, for each app they may open, what they may see
-- of it: [{app, permissions, works, opens, attributes}], where `works` and `opens` are the
-- entries whose permission they hold and `attributes` their assigned texts for the names
-- the app's file lists. A piece narrowed by any other name, or by one they have no value
-- for, is not theirs.
CREATE FUNCTION public.app_work_waiting(person text,opened jsonb) RETURNS TABLE(id uuid,app text,work text,
  title text,open_name text,open_key text,due date,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT w.id,w.app,w.work,w.title,w.open_name,w.open_key,w.due,w.created_at
    FROM jsonb_to_recordset(opened) AS o(app text,permissions jsonb,works jsonb,opens jsonb,attributes jsonb)
      JOIN public.app_work w ON w.app=o.app AND w.ended_at IS NULL
    WHERE o.works ? w.work AND o.opens ? w.open_name
      AND (w.for_people @> ARRAY[person] OR (o.permissions ? w.for_permission
        AND NOT EXISTS(SELECT FROM jsonb_each(w.where_values) f
          WHERE (o.attributes->f.key ?| ARRAY(SELECT jsonb_array_elements_text(f.value))) IS NOT TRUE)))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_waiting(text,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_waiting(text,jsonb) TO api_rw;
--> statement-breakpoint
create or replace function public.notification_queue(target uuid, enabled text[]) returns uuid
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare setting public.notification_setting; due timestamptz; observed timestamptz=clock_timestamp(); recipient text; rule_name text; wanted jsonb; about_work boolean;
begin
  if target is null then return null; end if;
  select recipient_user_id,rule,kind='work' into strict recipient,rule_name,about_work from public.notification where id=target;
  select * into setting from public.notification_setting where user_id=recipient for share;
  if not found then
    setting.channels=array['inbox']; setting.timezone='UTC'; setting.digest='off'; setting.digest_hour=8;
  end if;
  wanted=coalesce(setting.rule_channels->rule_name,to_jsonb(setting.channels));
  -- Both inbox visibility and the provider queue record the choice at creation. A message
  -- about work is never in the inbox: the work itself is listed there.
  update public.notification set inbox_visible=(wanted ? 'inbox' and not about_work) where id=target;
  due=public.notification_due(setting,observed);
  insert into public.notification_delivery(notification_id,channel,status,reason,due_at,batch_key,attempted_at)
    select target,channel,case when channel='inbox' then 'done' else 'pending' end,
      case when channel='inbox' then 'ok' end,case when channel='inbox' then observed else due end,
      case when setting.digest='daily' then (due at time zone setting.timezone)::date::text else target::text end,
      case when channel='inbox' then observed end
    from (select distinct jsonb_array_elements_text(wanted) as channel) c
    where (channel='inbox' or channel=any(enabled)) and not (channel='inbox' and about_work) on conflict do nothing;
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
  -- What was done before its message left is told to nobody.
  update public.notification_delivery d set status='failed',reason='recipient_unavailable'
    from public.notification n join public.app_work w on w.id=n.work_id
    where d.notification_id=n.id and d.status='pending' and n.kind='work' and w.ended_at is not null;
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
  -- Waits for a change of claimed work that is not committed yet (app_work_set).
  perform from public.app_work w where w.id in (select n.work_id from public.notification n
      join public.notification_delivery d on d.notification_id=n.id where d.batch_id=handle and n.kind='work')
    order by w.id for share;
  return jsonb_build_object('batch_id',handle,'count',claimed);
end $$;
--> statement-breakpoint
-- The sixteen the api decides are the sixteen a release shows, and work comes after
-- everything else in both, so an app's messages push no alert or question out of a digest.
create or replace function public.notification_delivery_approve(handle uuid, permitted uuid[]) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  -- NULL abandons a failed policy or audit decision. An empty array approves links only.
  if cardinality(permitted)>16 or exists (
    select id from unnest(permitted) id group by id having id is null or count(*)<>1
  ) or exists (
    select unnest(permitted) except select notification_id from (
      select d.notification_id from public.notification_delivery d join public.notification n on n.id=d.notification_id
      where d.batch_id=handle and d.status='sending' order by n.kind='work',d.notification_id limit 16
    ) detail
  ) then raise exception 'notification authority outside batch'; end if;
  update public.notification_delivery set review_pending=false,allowed_ids=permitted
    where batch_id=handle and review_pending and status='sending'
      and attempted_at>clock_timestamp()-interval '10 seconds';
end $$;
--> statement-breakpoint
create or replace function public.notification_delivery_release(handle uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare anchor public.notification_delivery; setting public.notification_setting; address text; items jsonb; reviewed_ids uuid[]; considered uuid[]; eligible_count bigint; current_revision bigint; observed timestamptz=clock_timestamp();
begin
  select revision into current_revision from public.access_state where id for share;
  select * into anchor from public.notification_delivery
    where batch_id=handle and status='sending' and allowed_ids is not null
      and attempted_at>observed-interval '10 seconds' for update;
  if not found then return null; end if;
  -- What the api was shown of this batch, before anything below leaves it.
  select array(select d.notification_id from public.notification_delivery d join public.notification n on n.id=d.notification_id
    where d.batch_id=handle and d.status='sending' order by n.kind='work',d.notification_id limit 16) into considered;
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
  -- Work that ends now waits until this batch is decided, or is seen as ended below.
  perform from public.app_work w join public.notification n on w.id=n.work_id
    join public.notification_delivery d on d.notification_id=n.id
    where d.batch_id=handle and d.status='sending' order by w.id for share of w;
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
  select array(select d.notification_id from public.notification_delivery d join public.notification n on n.id=d.notification_id
    where d.batch_id=handle and d.status='sending' order by n.kind='work',d.notification_id limit 16)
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
  -- Work the api was not shown waits for the next digest. Of the rest, a piece that ended,
  -- changed since the lane took it (whom it is for and what it says may both have), is not
  -- this person's any more or was decided before an access change is told in no way:
  -- not as a line without its title, and not in the count.
  update public.notification_delivery d set status='pending',attempted_at=null,batch_id=null,review_pending=false,allowed_ids=null,access_revision=null
    from public.notification n where d.notification_id=n.id and d.batch_id=handle and d.status='sending'
      and n.kind='work' and not (n.id=any(considered));
  update public.notification_delivery d set status='failed',reason='recipient_unavailable',review_pending=false,allowed_ids=null
    from public.notification n join public.app_work w on w.id=n.work_id
    where d.notification_id=n.id and d.batch_id=handle and d.status='sending' and n.kind='work'
      and (w.ended_at is not null or w.updated_at>anchor.attempted_at
        or anchor.access_revision is distinct from current_revision or not (n.id=any(anchor.allowed_ids)));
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
    -- Work shows the title and date it has now, under the labels of the app and the work.
    case when n.kind='work'
    then jsonb_build_object('kind','work','label',n.work_label,'title',w.title,'due',w.due,'withheld',false,'link',n.link)
    -- A question event shows its title, the resource's label and who it went
    -- to, only while the recipient was decided to see the question for this
    -- access revision. Never the question's or an answer's body.
    when n.kind='question' and q.id is not null and anchor.access_revision=current_revision and n.id=any(anchor.allowed_ids)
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
    end order by n.kind='work',n.id) filter (where d.notification_id=any(reviewed_ids)),
    count(*) into items,eligible_count
    from public.notification_delivery d
    join public.notification n on n.id=d.notification_id
    left join public.question q on q.id=n.question_id
    left join public.app_work w on w.id=n.work_id
    left join published_catalog on true
    where d.batch_id=handle and d.status='sending'
      and not exists (select from rejected_personal r where r.notification_id=d.notification_id);
  -- Nothing of it is left, so the lane stops here and does not wait for a decision.
  if eligible_count=0 then return jsonb_build_object('send',false); end if;
  -- Events outside the reviewed window contribute to the count only.
  return jsonb_build_object('email',address,'channel',anchor.channel,
    'items',coalesce(items,'[]'::jsonb),'count',eligible_count);
end $$;
--> statement-breakpoint
-- Tells these people of a piece that was just set, by email or Slack as each chose for its
-- rule `work:<app>/<work>`. The api names those it is for; whether each may still see it is
-- decided again when the message leaves. `most` is how many messages one person gets from one
-- app in a UTC day and `most_total` how many everyone together gets. Both counts stand apart
-- from the pieces, so ending one and setting it again starts no new count. A person with
-- neither channel on is not counted. An update (`fresh` is false) tells nobody: a message that
-- has not left yet follows the piece to its new address, or ends where the piece is no longer
-- for its person.
CREATE FUNCTION public.app_work_tell(piece uuid,fresh boolean,shown text,address text,recipients text[],enabled text[],
  most integer,most_total integer,request uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE held public.app_work; rule_name text; person text; made uuid; total integer=0; used integer;
  today timestamptz=date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  IF recipients IS NULL OR cardinality(recipients)>1000 OR (most>=1 AND most_total>=1) IS NOT TRUE THEN
    RAISE 'Name at most 1000 recipients and both limits' USING errcode='22023';
  END IF;
  -- The lock app_work_set takes, and before the piece's row as there: of two calls at once the
  -- second counts what the first told.
  PERFORM pg_advisory_xact_lock(hashtextextended('app_work:'||w.app,0)) FROM public.app_work w WHERE w.id=piece;
  SELECT * INTO held FROM public.app_work w WHERE w.id=piece AND w.ended_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF (address ~ ('^/apps/'||held.app||'([/?]|$)')) IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='notification_link';
  END IF;
  rule_name='work:'||held.app||'/'||held.work;
  IF fresh IS NOT TRUE THEN
    UPDATE public.notification n SET link=address,work_label=shown
      WHERE n.work_id=piece AND (n.link,n.work_label) IS DISTINCT FROM (address,shown);
    -- One the lane holds at this moment is skipped, never waited for: its release refuses it.
    UPDATE public.notification_delivery d SET status='failed',reason='recipient_unavailable'
      WHERE d.status='pending' AND (d.notification_id,d.channel) IN (
        SELECT p.notification_id,p.channel FROM public.notification_delivery p JOIN public.notification n ON n.id=p.notification_id
          WHERE n.work_id=piece AND p.status='pending' AND NOT (n.recipient_user_id=ANY(recipients)) FOR UPDATE OF p SKIP LOCKED);
    RETURN 0;
  END IF;
  SELECT coalesce(max(r.count),0) INTO used FROM public.query_rate r
    WHERE r.bucket='app_work_message' AND r.principal_kind='service_account' AND r.principal_id=held.app AND r.window_start=today;
  FOR person IN
    SELECT u.id FROM public."user" u JOIN public.notification_setting s ON s.user_id=u.id
      WHERE u.id=ANY(recipients) AND u.banned IS DISTINCT FROM true
        AND EXISTS(SELECT FROM jsonb_array_elements_text(coalesce(s.rule_channels->rule_name,to_jsonb(s.channels))) c(name)
          WHERE c.name IN ('email','slack') AND c.name=ANY(enabled))
      ORDER BY u.id
  LOOP
    EXIT WHEN used+total>=most_total;
    INSERT INTO public.query_rate AS r(bucket,principal_kind,principal_id,window_start,count)
      VALUES('app_work_message','person',held.app||':'||person,today,1)
      ON CONFLICT(bucket,principal_kind,principal_id,window_start) DO UPDATE SET count=r.count+1 WHERE r.count<most;
    CONTINUE WHEN NOT FOUND;
    INSERT INTO public.notification(recipient_user_id,kind,rule,work_id,work_label,"group",withheld,link,inbox_visible)
      VALUES(person,'work',rule_name,piece,shown,'{}'::jsonb,false,address,false) RETURNING id INTO made;
    PERFORM public.notification_queue(made,enabled);
    INSERT INTO public.audit_event(principal_kind,principal_id,roles,via,request_id,action,resource_kind,resource_id,decision,status)
      VALUES('person',person,'{}','api',request,'notify','notification',made::text,'allow','ok');
    total=total+1;
  END LOOP;
  IF total>0 THEN
    INSERT INTO public.query_rate AS r(bucket,principal_kind,principal_id,window_start,count)
      VALUES('app_work_message','service_account',held.app,today,total)
      ON CONFLICT(bucket,principal_kind,principal_id,window_start) DO UPDATE SET count=r.count+excluded.count;
  END IF;
  RETURN total;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.app_work_tell(uuid,boolean,text,text,text[],text[],integer,integer,uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.app_work_tell(uuid,boolean,text,text,text[],text[],integer,integer,uuid) TO api_rw;
