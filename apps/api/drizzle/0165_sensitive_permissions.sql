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
      and "notification"."group" ?& array['app','permission','app_label','permission_label','people','count','by','cause']
      and "notification"."group" - array['app','permission','app_label','permission_label','people','count','by','cause']='{}'::jsonb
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
-- The change itself, as 0035 made it. access_apply below runs it and then decides.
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
-- Compares what these people (everyone without a list) hold now with what was recorded,
-- records it, and answers the gains. Each gain has an audit row, and each owner with an
-- account gets one inbox notice for a permission, whoever many people gained it at once.
-- cause: change (an administrator's, by actor), sign_in (the person's own facts or an
-- invitation) or reading (a deployed file or policy). A change by which the actor gains
-- one is refused while others is true.
CREATE FUNCTION public.access_sensitive_settle(people text[],cause text,actor text,actor_session text,
  channel text,client text,request uuid,others boolean) RETURNS jsonb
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
  IF gains IS NULL THEN RETURN '[]'; END IF;
  IF others AND EXISTS(SELECT FROM jsonb_array_elements(gains) g WHERE g->>'person_id'=actor) THEN
    RAISE EXCEPTION 'Another administrator must give you this' USING ERRCODE='23514',CONSTRAINT='access_sensitive_self_check';
  END IF;
  INSERT INTO public.audit_event(principal_kind,principal_id,via,client_id,session_id,request_id,
      action,resource_kind,resource_id,decision,status,roles,actor_person_id,actor_session_id,"after")
    SELECT CASE WHEN cause='reading' THEN 'system' ELSE 'person' END,
        CASE cause WHEN 'reading' THEN 'sensitive_permissions' WHEN 'sign_in' THEN g->>'person_id' ELSE actor END,
        channel,client,actor_session,request,'access_sensitive_gain','access',(g->>'app')||'.'||(g->>'permission'),'allow','ok',
        CASE WHEN actor IS NULL THEN '{}' ELSE ARRAY(SELECT jsonb_array_elements_text(public.access_person(actor)->'roles')) END,
        actor,actor_session,
        jsonb_build_object('person_id',g->'person_id','app',g->'app','permission',g->'permission','roles',g->'roles',
          'cause',cause,'told',g->'owners')
      FROM jsonb_array_elements(gains) g;
  INSERT INTO public.notification(recipient_user_id,kind,rule,"group",withheld,link)
    SELECT o.owner,'access','access:'||(g.app)||'/'||(g.permission),
        jsonb_build_object('app',g.app,'permission',g.permission,'app_label',g.app_label,'permission_label',g.permission_label,
          'people',to_jsonb((array_agg(g.person_id ORDER BY g.person_id))[1:20]),'count',count(*),'by',actor,'cause',cause),
        false,'/inbox'
      FROM jsonb_to_recordset(gains) AS g(person_id text,app text,permission text,app_label text,permission_label text,owners jsonb),
        jsonb_array_elements_text(g.owners) AS o(owner)
      GROUP BY o.owner,g.app,g.permission,g.app_label,g.permission_label;
  RETURN gains;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_settle(text[],text,text,text,text,text,uuid,boolean) FROM PUBLIC;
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
    PERFORM public.access_sensitive_settle(NULL,'reading',NULL,NULL,'api',NULL,gen_random_uuid(),false);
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
-- What follows a change that access_apply_change made, before it is committed.
CREATE FUNCTION public.access_sensitive_change(result jsonb,person_id text,session_id text,channel text,client text,
  request uuid,others boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE gains jsonb; rule public.access_assignment;
BEGIN
  IF NOT EXISTS(SELECT FROM public.sensitive_role) THEN RETURN '[]'; END IF;
  gains=public.access_sensitive_settle(public.access_change_people(result),'change',person_id,session_id,channel,client,request,others);
  rule=jsonb_populate_record(NULL::public.access_assignment,result->'assignment');
  -- A rule for one's own address or domain through another provider is one sign-in away
  -- from an assignment to oneself, so it is refused as one.
  IF others AND rule.state<>'revoked' AND EXISTS(SELECT FROM public.sensitive_role r JOIN public."user" u ON u.id=person_id
      WHERE r.role=ANY(rule.roles) AND public.access_matches(rule,u.email,rule.provider,true,true,u.groups)
        AND NOT EXISTS(SELECT FROM public.sensitive_holder h
          WHERE (h.person_id,h.app,h.permission)=(u.id,r.app,r.permission))) THEN
    RAISE EXCEPTION 'Another administrator must give you this' USING ERRCODE='23514',CONSTRAINT='access_sensitive_self_check';
  END IF;
  RETURN gains;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_change(jsonb,text,text,text,text,uuid,boolean) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.access_apply(person_id text,session_id text,channel text,client text,
  request uuid,change jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE others boolean; result jsonb;
BEGIN
  PERFORM public.lock_access_state();
  -- Before the change, so no change can first take the other administrators away.
  others=EXISTS(SELECT FROM public.sensitive_role) AND EXISTS(SELECT FROM public.access_other_admins(person_id));
  result=public.access_apply_change(person_id,session_id,channel,client,request,change);
  PERFORM public.access_sensitive_change(result,person_id,session_id,channel,client,request,others);
  RETURN result;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_apply(text,text,text,text,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- What a change would do, by making it and taking it back: the same refusals, and the
-- roles and values before and after of each person it touches, for the api to ask Cerbos
-- about. A change it refuses for oneself is answered as refused, with who could make it.
CREATE FUNCTION public.access_change_preview(person_id text,session_id text,channel text,client text,
  request uuid,change jsonb,rights jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE result jsonb; admins jsonb='[]'; gains jsonb='[]'; refused boolean=false; hit text;
  rule public.access_assignment; people text[]; afterwards jsonb; invited jsonb;
BEGIN
  PERFORM FROM public.access_state WHERE id FOR UPDATE;
  BEGIN
    IF rights IS NOT NULL THEN PERFORM public.access_sensitive_set(rights,false); END IF;
    SELECT coalesce(jsonb_agg(o.name ORDER BY o.name),'[]') INTO admins FROM public.access_other_admins(person_id) o;
    result=public.access_apply_change(person_id,session_id,channel,client,request,change);
    people=public.access_change_people(result);
    SELECT coalesce(jsonb_object_agg(p.id,public.access_person(p.id)-'assignments'),'{}') INTO afterwards
      FROM unnest(people) AS p(id);
    rule=jsonb_populate_record(NULL::public.access_assignment,result->'assignment');
    IF rule.state='pending' THEN
      invited=public.access_person(rule.email,rule.provider,true,false,ARRAY[]::text[],false,true)-'assignments';
    END IF;
    BEGIN
      gains=public.access_sensitive_change(result,person_id,session_id,channel,client,request,admins<>'[]');
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS hit=CONSTRAINT_NAME;
      IF hit<>'access_sensitive_self_check' THEN RAISE; END IF;
      refused=true;
      gains=public.access_sensitive_change(result,person_id,session_id,channel,client,request,false);
    END;
    -- The last administrator and the like, which a commit would refuse.
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'Taken back' USING ERRCODE='MB001';
  EXCEPTION WHEN SQLSTATE 'MB001' THEN NULL; END;
  RETURN jsonb_build_object('rule',result->'assignment','invited',invited,'gains',gains,'refused',refused,'admins',admins,
    'people',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',u.id,'name',u.name,'email',u.email,
        'before',was.held,'after',afterwards->u.id) ORDER BY u.id),'[]')
      FROM public."user" u, LATERAL (SELECT public.access_person(u.id)-'assignments' AS held) was
      WHERE u.id=ANY(people) AND was.held IS DISTINCT FROM afterwards->u.id));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
-- Every other way to gain one: an invitation accepted or a rule met at sign-in, a claim
-- of the operator. It runs at the commit and finds nothing left where access_apply decided.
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
  PERFORM public.access_sensitive_settle(people,'sign_in',NULL,NULL,'web',NULL,gen_random_uuid(),false);
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.access_sensitive_follow() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.access_apply(text,text,text,text,uuid,jsonb),public.access_sensitive_set(jsonb,boolean),
  public.access_other_admins(text),public.access_change_preview(text,text,text,text,uuid,jsonb,jsonb) TO api_rw;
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
