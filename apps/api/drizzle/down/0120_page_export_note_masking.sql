-- Reverses 0120: no note decision on a page export, the answer trigger of
-- 0091, and a decision only beside an answer. The record target check 0120
-- redefines stays: it reads nothing 0120 adds, and 0107's would show other
-- records' split values in a refusal again. down/0107 replaces it.
drop function public.page_export_note_masking(uuid, jsonb);
create or replace function public.page_export_answer() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare item jsonb := coalesce(new.masking,'{"unmasked":[],"masked":[],"catalog":""}'::jsonb);
begin
  update public.page_export e set
    answers=array_append(e.answers,new.id),
    masking=jsonb_build_object(
      'unmasked',(select coalesce(jsonb_agg(distinct tag order by tag),'[]'::jsonb) from (
        select jsonb_array_elements_text(coalesce(e.masking->'unmasked','[]'::jsonb))
        union select jsonb_array_elements_text(item->'unmasked')) t(tag)),
      'masked',(select coalesce(jsonb_agg(distinct tag order by tag),'[]'::jsonb) from (
        select jsonb_array_elements_text(coalesce(e.masking->'masked','[]'::jsonb))
        union select jsonb_array_elements_text(item->'masked')) t(tag)),
      'catalog',case
        when e.masking is null then coalesce(item->>'catalog','')
        when e.masking->>'catalog'=coalesce(item->>'catalog','') then e.masking->>'catalog'
        else '' end)
  where e.id=new.page_export_id;
  return null;
end $$;
update public.page_export set masking=null where cardinality(answers)=0;
alter table public.page_export drop constraint page_export_masking;
alter table public.page_export add constraint page_export_masking check (("page_export"."masking" is null) = (cardinality("page_export"."answers") = 0) and ("page_export"."masking" is null or (jsonb_typeof("page_export"."masking") = 'object' and jsonb_typeof("page_export"."masking"->'unmasked') = 'array' and jsonb_typeof("page_export"."masking"->'masked') = 'array' and not jsonb_path_exists("page_export"."masking", '$."unmasked"[*]?(@.type() != "string")'::jsonpath) and not jsonb_path_exists("page_export"."masking", '$."masked"[*]?(@.type() != "string")'::jsonpath) and coalesce("page_export"."masking"->>'catalog', '') ~ '^([a-f0-9]{64})?$')));
