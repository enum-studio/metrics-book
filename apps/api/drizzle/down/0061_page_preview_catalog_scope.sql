DROP FUNCTION public.page_preview_observe_catalog(bytea,text[],timestamptz);
DROP TABLE public.page_preview_catalog_scope;
ALTER TABLE public.page_preview DROP COLUMN catalog_datasets;
