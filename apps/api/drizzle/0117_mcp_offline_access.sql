-- Every grant a person gives an MCP client carries offline_access, so the
-- client gets a refresh token (oauth.ts, keepConnectorConnected). Better Auth
-- 1.7.12 stores every dynamically registered or metadata-document client with
-- the full registration scope set, offline_access included; a client stored
-- before that kept the narrower list it asked for, and the provider would
-- refuse the added scope. This widens those rows once. The CLI's client and
-- service accounts keep their own scopes: neither has a consent to carry it.
UPDATE public.oauth_client
   SET scopes = array_append(scopes, 'offline_access')
 WHERE scopes IS NOT NULL
   AND NOT ('offline_access' = ANY (scopes))
   AND client_id <> 'mb-cli'
   AND client_id NOT LIKE 'sa:%';
