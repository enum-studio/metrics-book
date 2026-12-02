-- The API inserts a page export's request columns only. The folded masking
-- decision and the answer ids are written by the page_export_answer trigger
-- (a security definer function), never by a role: INSERT narrows from the
-- whole table to the columns export() writes, and the table keeps no other
-- INSERT privilege.
revoke insert on public.page_export from api_rw;
--> statement-breakpoint
grant insert(id,page,format,filters,parameter,theme,requested_by,connection,datasets,required_filters) on public.page_export to api_rw;
