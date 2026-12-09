-- Restores 0118's connector_grant_live and drops the declared app shape.
create or replace function public.connector_grant_live(person_id text,client text) returns boolean
language sql volatile set search_path=pg_catalog,public as $$
  select person_id is not null and client is not null and client<>'mb-cli' and client not like 'sa:%'
    and exists(select from public."user" u where u.id=person_id and not u.banned)
    and exists(select from public.oauth_client c where c.client_id=client and c.disabled is not true)
    and exists(select from public.oauth_consent k where k.user_id=person_id and k.client_id=client)
    and exists(select from public.oauth_refresh_token t where t.user_id=person_id and t.client_id=client
      and t.revoked is null
      and t.expires_at>(pg_catalog.clock_timestamp() at time zone 'UTC')
      and t.auth_time>(pg_catalog.clock_timestamp() at time zone 'UTC')-interval '30 days'
      and not exists(select from public.session s where s.id=t.session_id and s.impersonated_by is not null)
      and not exists(select from public.access_impersonation i where i.target_session_id=t.session_id))
$$;
--> statement-breakpoint
ALTER TABLE "oauth_client" DROP CONSTRAINT "oauth_client_declared_app_check";
