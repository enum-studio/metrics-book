-- A project's declared apps (access/apps.yml, src/auth/declared-apps.ts) are
-- the OAuth clients named app:<name>: public, the authorization code grant
-- with PKCE and its refresh, no secret and no keys, never skipping consent,
-- and read scopes only. The api makes them at start from the declaration; no
-- other client may take the prefix, so dynamic registration and a client ID
-- metadata document (a URL) never can. Every condition is inside one
-- COALESCE, so a NULL column fails the check instead of passing it.
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_declared_app_check" CHECK (
  "client_id" NOT LIKE 'app:%' OR COALESCE(
    "client_id" ~ '^app:[a-z][a-z0-9_]*$'
    AND "token_endpoint_auth_method" = 'none'
    AND "grant_types" = ARRAY['authorization_code', 'refresh_token']::text[]
    AND "response_types" = ARRAY['code']::text[]
    AND "require_pkce"
    AND "client_secret" IS NULL AND "jwks" IS NULL AND "jwks_uri" IS NULL
    AND "client_discovery_id" IS NULL
    AND NOT COALESCE("skip_consent", false)
    AND "scopes" <@ ARRAY['profile', 'offline_access', 'metrics:read']::text[]
    AND COALESCE("client_credentials_scopes", '{}') = '{}',
    false)
);--> statement-breakpoint

-- A declared app reads only, over /api/v1: it is never a connector that
-- writes on its grant (0118), whatever channel a caller names.
create or replace function public.connector_grant_live(person_id text,client text) returns boolean
language sql volatile set search_path=pg_catalog,public as $$
  select person_id is not null and client is not null and client<>'mb-cli' and client not like 'sa:%'
    and client not like 'app:%'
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
