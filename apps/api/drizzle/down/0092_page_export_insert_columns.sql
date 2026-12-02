-- Reverses 0092: api_rw inserts every page_export column again.
revoke insert on public.page_export from api_rw;
grant insert on public.page_export to api_rw;
