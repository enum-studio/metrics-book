-- Reverses 0090: stored answers keep no masking decision.
alter table public.query_result drop constraint query_result_masking_check;
revoke insert (masking) on public.query_result from api_rw;
alter table public.query_result drop column masking;
