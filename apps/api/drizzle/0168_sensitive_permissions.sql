CREATE TABLE "sensitive_holder" (
	"person_id" text NOT NULL,
	"app" text NOT NULL,
	"permission" text NOT NULL,
	"sure" boolean NOT NULL,
	"basis" text NOT NULL,
	"since" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "sensitive_holder_person_id_app_permission_pk" PRIMARY KEY("person_id","app","permission")
);
--> statement-breakpoint
CREATE TABLE "sensitive_role" (
	"app" text NOT NULL,
	"permission" text NOT NULL,
	"role" text NOT NULL,
	"sure" boolean NOT NULL,
	"app_label" text NOT NULL,
	"permission_label" text NOT NULL,
	"owner" text NOT NULL,
	CONSTRAINT "sensitive_role_app_permission_role_pk" PRIMARY KEY("app","permission","role"),
	CONSTRAINT "sensitive_role_names" CHECK ("sensitive_role"."app" ~ '^[a-z][a-z0-9_]{0,62}$' and "sensitive_role"."permission" ~ '^[a-z][a-z0-9_]{0,62}$' and length("sensitive_role"."role") >= 1),
	CONSTRAINT "sensitive_role_labels" CHECK (char_length("sensitive_role"."app_label") >= 1 and char_length("sensitive_role"."app_label") <= 1000 and char_length("sensitive_role"."permission_label") >= 1 and char_length("sensitive_role"."permission_label") <= 1000 and length("sensitive_role"."owner") >= 1)
);
--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_kind";--> statement-breakpoint
ALTER TABLE "notification" DROP CONSTRAINT "notification_link";--> statement-breakpoint
ALTER TABLE "sensitive_holder" ADD CONSTRAINT "sensitive_holder_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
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
      and cardinality("notification"."unmasked_tags")=0)
      or ("notification"."kind"='access' and "notification"."rule" ~ '^access:[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}$'
      and "notification"."group" ?& array['app','permission','app_label','permission_label','people','count','by','cause','suspended','suspended_count']
      and "notification"."group" - array['app','permission','app_label','permission_label','people','count','by','cause','suspended','suspended_count']='{}'::jsonb
      and "notification"."severity" is null and "notification"."metric" is null and "notification"."period" is null
      and "notification"."value" is null and "notification"."change" is null and not "notification"."withheld" and "notification"."follow_up" is null
      and "notification"."catalog_sync_id" is null and "notification"."semantic_source_digest" is null and "notification"."personal_rule_id" is null and "notification"."team_rule_id" is null
      and "notification"."question_id" is null and "notification"."question_event" is null and "notification"."question_label" is null and "notification"."question_routed_to" is null
      and cardinality("notification"."unmasked_tags")=0));--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_link" CHECK (("notification"."kind" in ('alert','delivery') and "notification"."link" ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or ("notification"."kind"='question' and "notification"."link"='/questions/'||"notification"."question_id"::text)
      or ("notification"."kind"='work' and octet_length("notification"."link") <= 800 and "notification"."link" ~ '^/apps/[a-z][a-z0-9_]{0,62}(/[A-Za-z0-9._~%-]+)*([?][A-Za-z0-9._~%=&-]*)?$'
      and "notification"."link" !~ '/[.][.]?([/?]|$)')
      or ("notification"."kind"='access' and "notification"."link"='/inbox'));--> statement-breakpoint
-- Only the functions below write these. Both are in a backup, so a restore tells nobody
-- again what they were told, and guards a sign-in before the api has read the policies.
REVOKE ALL ON TABLE public.sensitive_role,public.sensitive_holder FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON TABLE public.sensitive_role,public.sensitive_holder TO backup_reader;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.sensitive_role,public.sensitive_holder TO access_owner;
--> statement-breakpoint
GRANT INSERT(recipient_user_id,kind,rule,"group",withheld,link) ON TABLE public.notification TO access_owner;
--> statement-breakpoint
-- When an administrator was suspended stands in the audit alone. access_owner writes the
-- audit and reads none of it: this runs as the audit's owner and answers one time, for one
-- suspended person who would be admin, from the last 24 hours, else null. Suspending
-- somebody who is suspended already is no new suspension.
CREATE FUNCTION public.access_admin_suspended_since(person_id text) RETURNS timestamp with time zone
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT max(e.at) FROM public.audit_event e JOIN public."user" u ON u.id=e.resource_id
    WHERE e.resource_id=person_id AND e.action='access_suspend' AND e.status='ok'
      AND e."before"->>'banned'='false' AND e.at>statement_timestamp()-interval '24 hours'
      AND u.banned
      AND public.access_person(u.email,u.provider,u.email_verified_at_sign_in,u.domain_verified,u.groups,false,false)->'roles' ? 'admin'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_admin_suspended_since(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.access_admin_suspended_since(text) TO access_owner;
--> statement-breakpoint
-- As 0103 left it, and a gain that a deployed file or policy gave is written by nobody.
create or replace function public.access_audit_guard() returns trigger
language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if current_user <> 'access_owner' and (
    starts_with(new.action,'access_') or starts_with(new.action,'impersonation_') or new.principal_kind='system'
    or new.actor_person_id is not null or new.actor_session_id is not null or new.impersonation_id is not null
  ) then raise exception 'Reserved access evidence' using errcode='42501'; end if;
  -- The refusal definers run as access_owner and copy the caller's principal type
  -- into principal_kind, so the owner exemption above must not admit 'system' for them.
  if new.principal_kind='system' and new.action not in ('access_alert_editors_remove','access_sensitive_gain')
    then raise exception 'Reserved system evidence' using errcode='42501'; end if;
  if current_user <> 'migrator' and starts_with(new.action,'team_alert_') and new.action <> 'team_alert_decision'
    then raise exception 'Reserved team alert evidence' using errcode='42501'; end if;
  return new;
end $$;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO access_owner;
--> statement-breakpoint
SET LOCAL ROLE access_owner;
--> statement-breakpoint
-- The change itself, as 0035 made it. access_apply_answered below runs it and then decides.
ALTER FUNCTION public.access_apply(text,text,text,text,uuid,jsonb) RENAME TO access_apply_change;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_apply_change(text,text,text,text,uuid,jsonb) FROM PUBLIC,api_rw;
--> statement-breakpoint
-- Who else could give this person a permission now: other people who are admin through a
-- live assignment, are not suspended and can sign in. Each has signed in once, or there
-- would be no such person; one who signs in with a password also has one set. An open
-- invitation, a service account and a local claim are no such person.
CREATE FUNCTION public.access_other_admins(person_id text) RETURNS TABLE(id text,name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT u.id,u.name FROM public."user" u
    WHERE u.id<>person_id AND NOT u.banned AND public.access_person(u.id)->'roles' ? 'admin'
      AND (u.provider<>'password' OR EXISTS(SELECT FROM public.password_credential c WHERE c.user_id=u.id))
    ORDER BY u.name,u.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_other_admins(text) FROM PUBLIC;
--> statement-breakpoint
-- access_admin_suspended_since asks it who is admin.
GRANT EXECUTE ON FUNCTION public.access_person(text,text,boolean,boolean,text[],boolean,boolean) TO migrator;
--> statement-breakpoint
-- Who would be one of them, had they not been suspended in the last 24 hours.
CREATE FUNCTION public.access_suspended_admins(person_id text) RETURNS TABLE(id text,name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT u.id,u.name FROM public."user" u
    WHERE u.id<>person_id AND u.banned
      AND (u.provider<>'password' OR EXISTS(SELECT FROM public.password_credential c WHERE c.user_id=u.id))
      AND public.access_admin_suspended_since(u.id) IS NOT NULL
    ORDER BY u.name,u.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_suspended_admins(text) FROM PUBLIC;
--> statement-breakpoint
-- Compares what these people (everyone without a list) hold now with what was recorded,
-- records it, and answers the gains. It tells nobody: access_sensitive_tell does.
CREATE FUNCTION public.access_sensitive_record(people text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE gains jsonb;
BEGIN
  WITH person AS MATERIALIZED (
    SELECT u.id,public.access_person(u.id) AS held FROM public."user" u WHERE people IS NULL OR u.id=ANY(people)
  ), holds AS MATERIALIZED (
    SELECT p.id,r.app,r.permission,bool_or(r.sure) AS sure,jsonb_agg(r.role ORDER BY r.role) AS roles,
        min(r.app_label) AS app_label,min(r.permission_label) AS permission_label,min(r.owner) AS owner,
        md5((p.held->'roles')::text||(p.held->'attributes')::text) AS basis
      FROM person p JOIN public.sensitive_role r ON p.held->'roles' ? r.role
      GROUP BY p.id,p.held,r.app,r.permission
  ), gone AS (
    DELETE FROM public.sensitive_holder h WHERE (people IS NULL OR h.person_id=ANY(people))
      AND NOT EXISTS(SELECT FROM holds n WHERE (n.id,n.app,n.permission)=(h.person_id,h.app,h.permission))
  ), gained AS MATERIALIZED (
    SELECT n.* FROM holds n
      LEFT JOIN public.sensitive_holder h ON (h.person_id,h.app,h.permission)=(n.id,n.app,n.permission)
      -- Where the role alone does not decide it, other roles or values may have.
      WHERE h.person_id IS NULL OR (NOT h.sure AND h.basis<>n.basis)
  ), kept AS (
    INSERT INTO public.sensitive_holder AS h (person_id,app,permission,sure,basis)
      SELECT n.id,n.app,n.permission,n.sure,n.basis FROM holds n
      ON CONFLICT (person_id,app,permission) DO UPDATE SET sure=excluded.sure,basis=excluded.basis,
        since=CASE WHEN NOT h.sure AND h.basis<>excluded.basis THEN excluded.since ELSE h.since END
  ), owners AS MATERIALIZED (
    SELECT g.app,u.id FROM (SELECT DISTINCT app,owner FROM gained) g JOIN public."user" u
      ON public.access_fold(u.email)=public.access_fold(g.owner) AND u.email_verified_at_sign_in AND NOT u.banned
      WHERE jsonb_array_length(public.access_person(u.id)->'roles')>0
  )
  SELECT jsonb_agg(jsonb_build_object('person_id',g.id,'app',g.app,'permission',g.permission,
      'app_label',g.app_label,'permission_label',g.permission_label,'roles',g.roles,
      'owners',(SELECT coalesce(jsonb_agg(o.id ORDER BY o.id),'[]') FROM owners o WHERE o.app=g.app))
      ORDER BY g.app,g.permission,g.id) INTO gains FROM gained g;
  RETURN coalesce(gains,'[]');
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_record(text[]) FROM PUBLIC;
--> statement-breakpoint
-- Each gain has an audit row, and each owner with an account gets one inbox notice for a
-- permission, however many people gained it at once. cause: change (an administrator's, by
-- actor), sign_in (the person's own facts or an invitation) or reading (a deployed file or
-- policy). suspended: the administrators without whose suspension the change would have
-- been refused.
CREATE FUNCTION public.access_sensitive_tell(gains jsonb,cause text,actor text,actor_session text,
  channel text,client text,request uuid,suspended text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF gains='[]' THEN RETURN; END IF;
  INSERT INTO public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,
      action,resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id,"after")
    SELECT CASE WHEN cause='reading' THEN 'system' ELSE 'person' END,
        CASE cause WHEN 'reading' THEN 'sensitive_permissions' WHEN 'sign_in' THEN g->>'person_id' ELSE actor END,
        channel,client,actor_session,request,'access_sensitive_gain','access',(g->>'app')||'.'||(g->>'permission'),'allow','ok',
        CASE WHEN actor IS NULL THEN '{}' ELSE ARRAY(SELECT jsonb_array_elements_text(public.access_person(actor)->'roles')) END,
        actor,actor_session,
        jsonb_build_object('person_id',g->'person_id','app',g->'app','permission',g->'permission','roles',g->'roles',
          'cause',cause,'told',g->'owners','suspended',suspended)
      FROM jsonb_array_elements(gains) g;
  INSERT INTO public.notification(recipient_user_id,kind,rule,"group",withheld,link)
    SELECT o.owner,'access','access:'||(g.app)||'/'||(g.permission),
        jsonb_build_object('app',g.app,'permission',g.permission,'app_label',g.app_label,'permission_label',g.permission_label,
          'people',to_jsonb((array_agg(g.person_id ORDER BY g.person_id))[1:20]),'count',count(*),'by',actor,'cause',cause,
          'suspended',suspended[1:20],'suspended_count',cardinality(suspended)),
        false,'/inbox'
      FROM jsonb_to_recordset(gains) AS g(person_id text,app text,permission text,app_label text,permission_label text,owners jsonb),
        jsonb_array_elements_text(g.owners) AS o(owner)
      GROUP BY o.owner,g.app,g.permission,g.app_label,g.permission_label;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_tell(jsonb,text,text,text,text,text,uuid,text[]) FROM PUBLIC;
--> statement-breakpoint
-- Records and tells what no administrator's change brought. It refuses nothing.
CREATE FUNCTION public.access_sensitive_settle(people text[],cause text,channel text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT public.access_sensitive_tell(public.access_sensitive_record(people),cause,NULL,NULL,channel,NULL,gen_random_uuid(),'{}')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_settle(text[],text,text) FROM PUBLIC;
--> statement-breakpoint
-- Which roles give which sensitive permission, as the api read it from Cerbos:
-- [{app, permission, role, sure, app_label, permission_label, owner}]. It answers whether
-- that is new. With everyone, all people are settled by it, so nobody holds one the owner
-- never heard of. A change of access calls it without first, so that what the change
-- brings is told as the change's, and with it after, where the reading was new.
CREATE FUNCTION public.access_sensitive_set(rights jsonb,everyone boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE fresh boolean;
BEGIN
  IF jsonb_typeof(rights) IS DISTINCT FROM 'array' THEN
    RAISE check_violation USING CONSTRAINT='sensitive_role_names';
  END IF;
  -- One reading at a time, without a change of access_state where nobody's access changed.
  PERFORM FROM public.access_state WHERE id FOR UPDATE;
  fresh=EXISTS((SELECT * FROM jsonb_populate_recordset(NULL::public.sensitive_role,rights))
      EXCEPT (SELECT * FROM public.sensitive_role))
    OR EXISTS((SELECT * FROM public.sensitive_role)
      EXCEPT (SELECT * FROM jsonb_populate_recordset(NULL::public.sensitive_role,rights)));
  IF fresh THEN
    DELETE FROM public.sensitive_role;
    INSERT INTO public.sensitive_role SELECT * FROM jsonb_populate_recordset(NULL::public.sensitive_role,rights);
  END IF;
  IF everyone THEN
    PERFORM public.access_sensitive_settle(NULL,'reading','api');
  END IF;
  RETURN fresh;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_set(jsonb,boolean) FROM PUBLIC;
--> statement-breakpoint
-- The people a change can have touched: those its rule matches, or the one it suspends.
CREATE FUNCTION public.access_change_people(result jsonb) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT CASE WHEN result ? 'person' THEN ARRAY[result->'person'->>'id'] ELSE ARRAY(SELECT u.id FROM public."user" u
    WHERE public.access_matches(jsonb_populate_record(NULL::public.access_assignment,result->'assignment'),
      u.email,u.provider,u.email_verified_at_sign_in,u.domain_verified,u.groups) ORDER BY u.id) END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_change_people(jsonb) FROM PUBLIC;
--> statement-breakpoint
-- What each of these people has: `now`, and `next`, with what waits for their address once
-- they sign in through the provider `via`. For a suspended person it is what they would have.
CREATE FUNCTION public.access_standing(people text[],via text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT coalesce(jsonb_object_agg(u.id,jsonb_build_object(
      'now',public.access_person(u.email,u.provider,u.email_verified_at_sign_in,u.domain_verified,u.groups,false,false)-'assignments',
      'next',CASE WHEN via IS NOT NULL
        THEN public.access_person(u.email,via,true,true,u.groups,false,true)-'assignments' END)),'{}')
    FROM public."user" u WHERE u.id=ANY(people)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_standing(text[],text) FROM PUBLIC;
--> statement-breakpoint
-- What must be read before a change is made, so that no change can first take the other
-- administrators away: what its maker and each other administrator have, those suspended in
-- the last 24 hours among them, the provider of the rule it touches, and whether it only
-- takes away.
CREATE FUNCTION public.access_change_before(person_id text,change jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT jsonb_build_object('via',rule.via,'narrows',coalesce(rule.narrows,false),'suspended',away.ids,'people',public.access_standing(
      ARRAY(SELECT access_change_before.person_id UNION SELECT o.id FROM public.access_other_admins(access_change_before.person_id) o
        UNION SELECT unnest(away.ids)),
      rule.via))
    FROM (SELECT ARRAY(SELECT s.id FROM public.access_suspended_admins(access_change_before.person_id) s) AS ids) away,
      (SELECT CASE WHEN change->>'kind'='create' THEN change->>'provider' ELSE held.provider END AS via,
        change->>'kind'='revoke' OR (held.roles @> ARRAY(SELECT jsonb_array_elements_text(change->'roles'))
          AND held.attributes @> (change->'attributes')) AS narrows
      FROM (SELECT) one LEFT JOIN public.access_assignment held
        ON CASE WHEN change->>'kind' IN ('update','revoke') THEN held.id=(change->>'id')::uuid END) rule
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_change_before(text,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- The sensitive permissions one person gains between two standings, each as app.permission.
-- Null says that it is not known. The answers are Cerbos's, as the api asked it:
-- [{id, roles, attributes, held}]. One counts only for exactly the roles and values it was
-- given for, so an answer that another change made stale proves nothing.
CREATE FUNCTION public.access_sensitive_gained(who text,was jsonb,becomes jsonb,answers jsonb) RETURNS text[]
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
  WITH asked AS MATERIALIZED (
    SELECT s.moment,(SELECT e->'held' FROM jsonb_array_elements(answers) e
        WHERE e->>'id'=who AND e->'roles'=s.standing->'roles' AND e->'attributes'=s.standing->'attributes' LIMIT 1) AS held
      FROM (VALUES ('was_now',was->'now'),('was_next',was->'next'),('now',becomes->'now'),('next',becomes->'next')) AS s(moment,standing)
      WHERE jsonb_typeof(s.standing)='object'
  )
  SELECT CASE WHEN was=becomes THEN '{}'
    WHEN EXISTS(SELECT FROM asked a WHERE a.held IS NULL) THEN NULL
    ELSE ARRAY(SELECT DISTINCT h.permission FROM asked a,LATERAL jsonb_array_elements_text(a.held) AS h(permission)
      WHERE a.moment IN ('now','next') AND NOT EXISTS(SELECT FROM asked b
        WHERE (b.moment='was_now' OR (b.moment='was_next' AND a.moment='next')) AND b.held ? h.permission)
      ORDER BY 1) END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_gained(text,jsonb,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- What follows a change that access_apply_change made, before it is committed: the record,
-- and the refusal of a sensitive permission for its own maker. earlier is what
-- access_change_before answered; without it nothing is refused. It answers the gains and the
-- ids of the administrators without whose suspension it would have refused.
CREATE FUNCTION public.access_sensitive_change(result jsonb,person_id text,session_id text,channel text,client text,
  request uuid,earlier jsonb,answers jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE gains jsonb; was jsonb=earlier->'people'; becomes jsonb; own text[]; gained boolean; could text[]; away text[]='{}';
BEGIN
  IF NOT EXISTS(SELECT FROM public.sensitive_role) THEN RETURN '{"gains":[],"suspended":[]}'; END IF;
  gains=public.access_sensitive_record(public.access_change_people(result));
  IF was IS NULL OR was-person_id='{}' THEN
    PERFORM public.access_sensitive_tell(gains,'change',person_id,session_id,channel,client,request,away);
    RETURN jsonb_build_object('gains',gains,'suspended',away);
  END IF;
  becomes=public.access_standing(ARRAY(SELECT jsonb_object_keys(was)),earlier->>'via');
  own=public.access_sensitive_gained(person_id,was->person_id,becomes->person_id,answers);
  IF own IS NULL THEN
    -- Nobody asked Cerbos about exactly this, so whatever may be a gain is one. That holds
    -- for a rule for one's own address or domain through another provider too, which is one
    -- sign-in away from an assignment to oneself.
    gained=EXISTS(SELECT FROM jsonb_array_elements(gains) g WHERE g->>'person_id'=person_id)
      OR (was->person_id->'next' IS DISTINCT FROM becomes->person_id->'next'
        AND EXISTS(SELECT FROM public.sensitive_role r WHERE becomes->person_id->'next'->'roles' ? r.role
          AND NOT EXISTS(SELECT FROM public.sensitive_holder h WHERE h.sure
            AND (h.person_id,h.app,h.permission)=(access_sensitive_change.person_id,r.app,r.permission))));
  ELSE
    gained=own<>'{}';
  END IF;
  IF gained THEN
    -- Who could make it instead. What only takes away must stay possible for somebody, so
    -- there an administrator who is known to gain one by it too, and would be refused as
    -- well, is none of them.
    could=ARRAY(SELECT o.id FROM jsonb_object_keys(was) AS o(id) WHERE o.id<>person_id
      AND NOT (own IS NOT NULL AND (earlier->>'narrows')::boolean
        AND coalesce(public.access_sensitive_gained(o.id,was->o.id,becomes->o.id,answers),'{}')<>'{}')
      ORDER BY 1);
    -- Somebody suspended refuses nothing, or one who is left alone could be locked out.
    IF EXISTS(SELECT FROM unnest(could) AS o(id) WHERE NOT earlier->'suspended' ? o.id) THEN
      RAISE EXCEPTION 'Another administrator must give you this' USING ERRCODE='23514',CONSTRAINT='access_sensitive_self_check';
    END IF;
    away=could;
  END IF;
  PERFORM public.access_sensitive_tell(gains,'change',person_id,session_id,channel,client,request,away);
  RETURN jsonb_build_object('gains',gains,'suspended',away);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_change(jsonb,text,text,text,text,uuid,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- A change with what Cerbos says its maker, and where they gain by it each other
-- administrator, may do before and after it (access_sensitive_gained).
CREATE FUNCTION public.access_apply_answered(person_id text,session_id text,channel text,client text,
  request uuid,change jsonb,answers jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE earlier jsonb; result jsonb;
BEGIN
  PERFORM public.lock_access_state();
  IF EXISTS(SELECT FROM public.sensitive_role) THEN earlier=public.access_change_before(person_id,change); END IF;
  result=public.access_apply_change(person_id,session_id,channel,client,request,change);
  PERFORM public.access_sensitive_change(result,person_id,session_id,channel,client,request,earlier,answers);
  RETURN result;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_apply_answered(text,text,text,text,uuid,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- Without an answer of Cerbos, so every change that may be a gain of its maker is one.
CREATE FUNCTION public.access_apply(person_id text,session_id text,channel text,client text,
  request uuid,change jsonb) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
  SELECT public.access_apply_answered(person_id,session_id,channel,client,request,change,NULL)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_apply(text,text,text,text,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- The standings of a change's maker and of each other administrator before and after it, by
-- making it and taking it back, for the api to ask Cerbos about, and who of them was
-- suspended in the last 24 hours. It refuses what the change does.
CREATE FUNCTION public.access_change_standing(person_id text,session_id text,channel text,client text,
  request uuid,change jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE earlier jsonb; becomes jsonb;
BEGIN
  PERFORM FROM public.access_state WHERE id FOR UPDATE;
  BEGIN
    earlier=public.access_change_before(person_id,change);
    PERFORM public.access_apply_change(person_id,session_id,channel,client,request,change);
    becomes=public.access_standing(ARRAY(SELECT jsonb_object_keys(earlier->'people')),earlier->>'via');
    RAISE EXCEPTION 'Taken back' USING ERRCODE='MB001';
  EXCEPTION WHEN SQLSTATE 'MB001' THEN NULL; END;
  RETURN jsonb_build_object('before',earlier->'people','after',becomes,'suspended',earlier->'suspended');
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_change_standing(text,text,text,text,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- What a change would do, by making it and taking it back: the same refusals, and the
-- roles and values before and after of each person it touches, for the api to ask Cerbos
-- about. A change it refuses for oneself is answered as refused, with who could make it, and
-- one it would refuse but for a suspension in the last 24 hours with who was suspended.
CREATE FUNCTION public.access_change_preview(person_id text,session_id text,channel text,client text,
  request uuid,change jsonb,rights jsonb,answers jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb; earlier jsonb; admins jsonb='[]'; follows jsonb; refused boolean=false; hit text;
  rule public.access_assignment; people text[]; afterwards jsonb; invited jsonb;
BEGIN
  PERFORM FROM public.access_state WHERE id FOR UPDATE;
  BEGIN
    IF rights IS NOT NULL THEN PERFORM public.access_sensitive_set(rights,false); END IF;
    SELECT coalesce(jsonb_agg(o.name ORDER BY o.name),'[]') INTO admins FROM public.access_other_admins(person_id) o;
    earlier=public.access_change_before(person_id,change);
    result=public.access_apply_change(person_id,session_id,channel,client,request,change);
    people=public.access_change_people(result);
    SELECT coalesce(jsonb_object_agg(p.id,public.access_person(p.id)-'assignments'),'{}') INTO afterwards
      FROM unnest(people) AS p(id);
    rule=jsonb_populate_record(NULL::public.access_assignment,result->'assignment');
    IF rule.state='pending' THEN
      invited=public.access_person(rule.email,rule.provider,true,false,ARRAY[]::text[],false,true)-'assignments';
    END IF;
    BEGIN
      follows=public.access_sensitive_change(result,person_id,session_id,channel,client,request,earlier,answers);
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS hit=CONSTRAINT_NAME;
      IF hit<>'access_sensitive_self_check' THEN RAISE; END IF;
      refused=true;
      follows=public.access_sensitive_change(result,person_id,session_id,channel,client,request,NULL,NULL);
    END;
    -- The last administrator and the like, which a commit would refuse.
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'Taken back' USING ERRCODE='MB001';
  EXCEPTION WHEN SQLSTATE 'MB001' THEN NULL; END;
  RETURN jsonb_build_object('rule',result->'assignment','invited',invited,'gains',follows->'gains','refused',refused,'admins',admins,
    'suspended',(SELECT coalesce(jsonb_agg(u.name ORDER BY u.name),'[]') FROM public."user" u WHERE follows->'suspended' ? u.id),
    'people',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',u.id,'name',u.name,'email',u.email,
        'before',was.held,'after',afterwards->u.id) ORDER BY u.id),'[]')
      FROM public."user" u, LATERAL (SELECT public.access_person(u.id)-'assignments' AS held) was
      WHERE u.id=ANY(people) AND was.held IS DISTINCT FROM afterwards->u.id));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- Every other way to gain one: an invitation accepted or a rule met at sign-in, a claim
-- of the operator. It runs at the commit and finds nothing left where access_apply_answered decided.
CREATE FUNCTION public.access_sensitive_follow() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE people text[];
BEGIN
  IF NOT EXISTS(SELECT FROM public.sensitive_role) THEN RETURN NULL; END IF;
  PERFORM public.lock_access_state();
  IF tg_table_name='user' THEN
    people=ARRAY[new.id];
  ELSIF tg_op='DELETE' THEN
    people=public.access_change_people(jsonb_build_object('assignment',to_jsonb(old)));
  ELSE
    people=public.access_change_people(jsonb_build_object('assignment',to_jsonb(new)));
    IF tg_op='UPDATE' THEN
      people=people||public.access_change_people(jsonb_build_object('assignment',to_jsonb(old)));
    END IF;
  END IF;
  PERFORM public.access_sensitive_settle(people,'sign_in','web');
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_follow() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.access_apply(text,text,text,text,uuid,jsonb),
  public.access_apply_answered(text,text,text,text,uuid,jsonb,jsonb),
  public.access_change_standing(text,text,text,text,uuid,jsonb),public.access_sensitive_set(jsonb,boolean),
  public.access_other_admins(text),public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb,jsonb) TO api_rw;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.access_sensitive_follow() TO migrator;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM access_owner;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER access_sensitive_follow AFTER INSERT OR UPDATE OR DELETE ON public.access_assignment
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.access_sensitive_follow();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER access_sensitive_follow AFTER INSERT ON public."user"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.access_sensitive_follow();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER access_sensitive_follow_update AFTER UPDATE ON public."user"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (old.email IS DISTINCT FROM new.email OR old.provider IS DISTINCT FROM new.provider
    OR old.email_verified_at_sign_in IS DISTINCT FROM new.email_verified_at_sign_in
    OR old.domain_verified IS DISTINCT FROM new.domain_verified OR old.groups IS DISTINCT FROM new.groups
    OR old.banned IS DISTINCT FROM new.banned)
  EXECUTE FUNCTION public.access_sensitive_follow();
--> statement-breakpoint
SET LOCAL ROLE access_owner;
REVOKE EXECUTE ON FUNCTION public.access_sensitive_follow() FROM migrator;
RESET ROLE;
