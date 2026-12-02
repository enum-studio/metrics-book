DROP TRIGGER catalog_model_profile_retain ON public.catalog_model_profile;
--> statement-breakpoint
DROP FUNCTION public.catalog_model_profile_retain();
--> statement-breakpoint
DROP TABLE public.catalog_model_profile_history;
--> statement-breakpoint
UPDATE public.catalog_model_profile profile
SET body = jsonb_set(profile.body, '{columns}', (
  SELECT jsonb_agg(
    jsonb_build_object('name', item->'name', 'null_count', item->'null_count',
      'non_null_count', item->'non_null_count', 'distinct_count', item->'distinct_count')
    ORDER BY position
  ) FROM jsonb_array_elements(profile.body->'columns') WITH ORDINALITY AS col(item, position)
));
--> statement-breakpoint
ALTER TABLE public.catalog_model_profile DROP CONSTRAINT catalog_model_profile_body_check;
--> statement-breakpoint
ALTER TABLE public.catalog_model_profile ADD CONSTRAINT catalog_model_profile_body_check CHECK (octet_length("catalog_model_profile"."body"::text)<=4096 and case when jsonb_typeof("catalog_model_profile"."body"->'columns')='array' then jsonb_typeof("catalog_model_profile"."body")='object' and "catalog_model_profile"."body" ?& array['row_count','sampled','sample_limit','columns'] and "catalog_model_profile"."body"-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length("catalog_model_profile"."body"->'columns')=cardinality("catalog_model_profile"."columns") else false end);
