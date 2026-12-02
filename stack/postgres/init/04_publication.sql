-- Trusted setup for immutable Postgres generations, replayed on existing volumes.
\connect warehouse
begin read write;
set local search_path=pg_catalog,pg_temp;
set local role none;
set local lock_timeout = '1s';
set local statement_timeout = '5s';
do $$ begin
  if not (select rolsuper from pg_roles where rolname=current_user) then
    raise exception 'Publication setup requires reviewed cluster administration' using errcode='42501';
  end if;
  if not exists(select from pg_roles where rolname='warehouse_publication') then
    create role warehouse_publication nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
    grant warehouse to warehouse_publication with admin false, set false;
  end if;
  if exists(select from pg_roles where rolname='warehouse_publication' and
    (rolcanlogin or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls or rolconfig is not null))
    or exists(select from pg_auth_members where roleid='warehouse_publication'::regrole)
    or exists(select from pg_auth_members where member='warehouse_publication'::regrole and
      (roleid <> 'warehouse'::regrole or admin_option or not inherit_option or set_option)) then
    raise exception 'Incompatible warehouse_publication role' using errcode='42501';
  end if;
  -- The publisher login seals and prunes. First start gives it a password
  -- (01_roles_and_databases.sh); an older volume gets it here, without LOGIN.
  if not exists(select from pg_roles where rolname='warehouse_publisher') then
    create role warehouse_publisher nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  -- Any membership, setting, default privilege or owned object would let the
  -- project login reach the publisher's session or the publisher reach code
  -- the project controls.
  if exists(select from pg_roles where rolname='warehouse_publisher' and
    (rolsuper or rolinherit or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls or rolconfig is not null))
    or exists(select from pg_db_role_setting where setrole in ('warehouse_publisher'::regrole,'warehouse_publication'::regrole))
    or exists(select from pg_auth_members where 'warehouse_publisher'::regrole in (roleid,member))
    or exists(select from pg_default_acl where defaclrole in ('warehouse_publisher'::regrole,'warehouse_publication'::regrole))
    or exists(select from pg_shdepend where refclassid='pg_authid'::regclass and deptype='o'
      and refobjid='warehouse_publisher'::regrole) then
    raise exception 'Incompatible warehouse_publisher role' using errcode='42501';
  end if;
  if not has_database_privilege('warehouse_publisher','warehouse','CONNECT') then
    grant connect on database warehouse to warehouse_publisher;
  end if;
end $$;
set local role warehouse_publication;
create schema if not exists publication_control authorization warehouse_publication;
do $$ begin
  if not exists(select from pg_namespace where nspname='publication_control'
    and nspowner='warehouse_publication'::regrole) then
    raise exception 'Incompatible publication_control owner; remove the untrusted schema before retrying';
  end if;
end $$;
-- A row without a run is a schema older than this registry. Project steps could
-- write to it when it was published, so it can never be sealed.
do $$ begin
  if to_regclass('publication_control.generation') is null then
    create table publication_control.generation (
      schema_name text primary key, schema_oid oid not null, run_id uuid unique,
      manifest_digest text, check ((run_id is null) = (manifest_digest is null))
    );
    insert into publication_control.generation(schema_name,schema_oid)
      select nspname,oid from pg_namespace where nspname ~ '^marts__[0-9a-f]{12}$';
  end if;
end $$;
do $$ begin
  if not exists(select from pg_class where oid='publication_control.generation'::regclass
    and relowner='warehouse_publication'::regrole and relkind='r') then
    raise exception 'Incompatible publication registry; restore trusted provisioning before retrying';
  end if;
end $$;
revoke all on publication_control.generation from public, warehouse;
revoke all on schema publication_control from public;
grant usage on schema publication_control to warehouse, warehouse_publisher;

-- No callback into project code runs with the publication owner's authority.
create or replace function publication_control.freeze(run uuid, digest text, names text[]) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp set lock_timeout='5s' as $$
declare
  target text := 'marts__' || left(replace(run::text,'-',''),12);
  namespace oid; relation record; permission record; previous record;
  quarantine text := 'build__' || replace(run::text,'-','');
begin
  -- Every check below reads the catalogs through the caller's snapshot, and an
  -- older snapshot cannot see what a project planted after it was taken.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'export_unavailable: seal needs read committed' using errcode='MB001';
  end if;
  -- Only this owner may lock its registry, so no project session can hold
  -- what serializes seal and prune.
  lock table publication_control.generation in exclusive mode;
  select oid into namespace from pg_namespace where nspname=target;
  select * into previous from publication_control.generation where schema_name=target;
  if found then
    -- A step that knows the digest can seal first, so the grants must match too.
    if previous.schema_oid=namespace and previous.run_id=run and previous.manifest_digest=digest
      and not exists(select from pg_class c where c.relnamespace=namespace and c.relkind='r'
        and c.relname<>'_metrics_book_publication'
        and has_table_privilege('warehouse_export_reader',c.oid,'SELECT') is distinct from coalesce(c.relname=any(names),false)) then
      return;
    end if;
    raise exception 'export_unavailable: publish a new run UUID' using errcode='MB002';
  end if;
  if namespace is null or exists(select from pg_namespace where oid=namespace and nspowner<>'warehouse'::regrole)
    or exists(select from pg_class where relnamespace=namespace and relname='_metrics_book_publication') then
    raise exception 'export_protection_upgrade: rebuild and publish a new run UUID' using errcode='MB003';
  end if;
  execute format('alter schema %I rename to %I',target,quarantine);
  if not exists(select from pg_namespace where oid=namespace and nspname=quarantine) then
    raise exception 'export_unavailable: source schema changed' using errcode='MB004';
  end if;
  execute format('create schema %I authorization warehouse_publication',target);
  for relation in select c.oid,c.relname from pg_class c where c.relnamespace=namespace and c.relkind in ('r','p','v','m','f') loop
    execute format('lock table %I.%I in access exclusive mode',quarantine,relation.relname);
    if not exists(select from pg_class where oid=relation.oid and relnamespace=namespace and relname=relation.relname) then
      raise exception 'export_unavailable: source relation changed' using errcode='MB005';
    end if;
    execute format('alter table %I.%I set schema %I',quarantine,relation.relname,target);
  end loop;
  execute format('drop schema %I restrict',quarantine);
  select oid into namespace from pg_namespace where nspname=target;
  if exists(select from pg_class c where c.relnamespace=namespace and
      (c.relkind not in ('r','i') or c.relpersistence<>'p' or c.relrowsecurity or c.relispartition))
    or exists(select from pg_index i join pg_class c on c.oid=i.indrelid
      where c.relnamespace=namespace and (i.indexprs is not null or i.indpred is not null))
    or exists(select from pg_statistic_ext e join pg_class c on c.oid=e.stxrelid where c.relnamespace=namespace)
    or exists(select from pg_attribute a join pg_class c on c.oid=a.attrelid
      where c.relnamespace=namespace and a.attnum>0 and not a.attisdropped and
      (a.attgenerated='v' or a.atttypid not in (
        'bool'::regtype,'int2'::regtype,'int4'::regtype,'int8'::regtype,
        'float4'::regtype,'float8'::regtype,'numeric'::regtype,'text'::regtype,
        'varchar'::regtype,'bpchar'::regtype,'date'::regtype,'time'::regtype,
        'timetz'::regtype,'timestamp'::regtype,'timestamptz'::regtype,
        'uuid'::regtype,'bytea'::regtype,'json'::regtype,'jsonb'::regtype)))
    or exists(select from pg_trigger t join pg_class c on c.oid=t.tgrelid where c.relnamespace=namespace)
    or exists(select from pg_rewrite r join pg_class c on c.oid=r.ev_class where c.relnamespace=namespace)
    or exists(select from pg_inherits i join pg_class c on c.oid in (i.inhrelid,i.inhparent) where c.relnamespace=namespace)
    or exists(select from pg_constraint k join pg_class c on c.oid in (k.conrelid,k.confrelid) where c.relnamespace=namespace and k.contype='f') then
    raise exception 'export_unsafe_relation: publish logged plain tables with builtin scalar columns and no virtual columns, triggers, rules, inheritance, RLS or foreign keys' using errcode='MB006';
  end if;
  if exists(select from pg_depend d,
    lateral pg_identify_object(d.refclassid,d.refobjid,d.refobjsubid) referenced
    -- A namespace has no schema of its own in pg_identify_object. The table's
    -- dependency on this exact sealed namespace is intrinsic, not project code.
    where coalesce(referenced.schema,'') not in ('pg_catalog',target)
      and not (d.refclassid='pg_namespace'::regclass and d.refobjid=namespace) and (
      (d.classid='pg_class'::regclass and d.objid in (select oid from pg_class where relnamespace=namespace))
      or (d.classid='pg_attrdef'::regclass and d.objid in (select a.oid from pg_attrdef a join pg_class c on c.oid=a.adrelid where c.relnamespace=namespace))
      or (d.classid='pg_constraint'::regclass and d.objid in (select k.oid from pg_constraint k join pg_class c on c.oid=k.conrelid where c.relnamespace=namespace))
    ))
    -- An extension has no schema, so the check above cannot see one, and dropping
    -- it drops its members whoever owns them.
    or exists(select from pg_depend d,
      lateral pg_identify_object(d.classid,d.objid,d.objsubid) member
      where d.deptype in ('e','x') and member.schema=target) then
    raise exception 'export_unsafe_relation: remove project-owned dependencies' using errcode='MB007';
  end if;
  execute format('grant usage on schema %I to warehouse, warehouse_diagnostics, warehouse_export_reader',target);
  for relation in select c.oid,c.relname from pg_class c where c.relnamespace=namespace and c.relkind='r' loop
    execute format('alter table %I.%I owner to warehouse_publication',target,relation.relname);
    for permission in select distinct a.grantee from pg_class c, lateral aclexplode(c.relacl) a where c.oid=relation.oid and a.grantee<>'warehouse_publication'::regrole loop
      execute format('revoke all on table %I.%I from %s cascade',target,relation.relname,
        case when permission.grantee=0 then 'public' else quote_ident(pg_get_userbyid(permission.grantee)) end);
    end loop;
    for permission in select att.attname,a.grantee from pg_attribute att, lateral aclexplode(att.attacl) a where att.attrelid=relation.oid loop
      execute format('revoke all (%I) on %I.%I from %s cascade',permission.attname,target,relation.relname,
        case when permission.grantee=0 then 'public' else quote_ident(pg_get_userbyid(permission.grantee)) end);
    end loop;
    execute format('grant select on %I.%I to warehouse, warehouse_diagnostics',target,relation.relname);
    if relation.relname=any(names) then
      execute format('grant select on %I.%I to warehouse_export_reader',target,relation.relname);
    end if;
  end loop;
  execute format('create table %I._metrics_book_publication(run_id uuid primary key, manifest_digest text not null, marts text[] not null)',target);
  execute format('insert into %I._metrics_book_publication values($1,$2,$3)',target) using run,digest,names;
  execute format('grant select on %I._metrics_book_publication to warehouse, warehouse_diagnostics, warehouse_export_reader',target);
  insert into publication_control.generation values(target,namespace,run,digest);
end $$;
alter function publication_control.freeze(uuid,text,text[]) owner to warehouse_publication;
revoke all on function publication_control.freeze(uuid,text,text[]) from public, warehouse;
grant execute on function publication_control.freeze(uuid,text,text[]) to warehouse_publisher;

-- A tombstone survives deletion, so a project cannot drop and refreeze a UUID.
create or replace function publication_control.prune(target text) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare relation record;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'export_unavailable: prune needs read committed' using errcode='MB008';
  end if;
  lock table publication_control.generation in exclusive mode;
  if target !~ '^marts__[0-9a-f]{12}$' or not exists(
    select from publication_control.generation g join pg_namespace n on n.oid=g.schema_oid
    where g.schema_name=target and n.nspname=target and n.nspowner='warehouse_publication'::regrole
  ) then
    raise exception 'export_unavailable' using errcode='MB009';
  end if;
  -- A view needs a share lock on what it reads, so once these are held no
  -- serve can point marts at this generation before the drop.
  for relation in select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname=target and c.relkind='r' loop
    execute format('lock table %I.%I in access exclusive mode',target,relation.relname);
  end loop;
  -- Catalogs only: serving.served_run belongs to the project login, so reading it
  -- here could run a policy or operator the project planted, as this owner.
  if exists(select from pg_depend d
    join pg_rewrite w on w.oid=d.objid
    join pg_class v on v.oid=w.ev_class
    join pg_namespace vn on vn.oid=v.relnamespace
    join pg_class t on t.oid=d.refobjid
    join pg_namespace tn on tn.oid=t.relnamespace
    where d.classid='pg_rewrite'::regclass and d.refclassid='pg_class'::regclass
      and vn.nspname='marts' and tn.nspname=target) then
    raise exception 'export_generation_served: serve another run first' using errcode='55006';
  end if;
  execute format('drop schema %I cascade',target);
end $$;
alter function publication_control.prune(text) owner to warehouse_publication;
revoke all on function publication_control.prune(text) from public, warehouse;
grant execute on function publication_control.prune(text) to warehouse_publisher;
commit;
