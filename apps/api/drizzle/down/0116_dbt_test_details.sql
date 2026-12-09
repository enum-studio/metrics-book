DROP TABLE public.catalog_dbt_test_sql;
ALTER TABLE public.catalog_dbt_test DROP CONSTRAINT catalog_dbt_test_description_check;
ALTER TABLE public.catalog_dbt_test DROP COLUMN description;
