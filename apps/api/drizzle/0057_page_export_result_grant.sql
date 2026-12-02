-- The result writer binds each stored answer to its originating page export.
-- Keep INSERT column-scoped; result clocks and all UPDATE authority stay closed.
GRANT INSERT (page_export_id) ON public.query_result TO api_rw;
