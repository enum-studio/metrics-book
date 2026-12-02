-- pg_dump locks excluded tables, but must not read credentials or transient results.
revoke select on public.session, public.jwks, public.verification,
  public.oauth_access_token, public.oauth_refresh_token, public.device_code,
  public.access_impersonation, public.query_execution, public.query_result,
  public.query_result_row, public.query_result_link, public.report_preview from backup_reader;
grant maintain on public.session, public.jwks, public.verification,
  public.oauth_access_token, public.oauth_refresh_token, public.device_code,
  public.access_impersonation, public.query_execution, public.query_result,
  public.query_result_row, public.query_result_link, public.report_preview to backup_reader;
