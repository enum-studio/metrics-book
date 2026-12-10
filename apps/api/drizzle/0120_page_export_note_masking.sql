-- A page export's render folds the masking of the notes it reads into the
-- export's decision, as it folds every stored answer's: a note's narrow is a
-- dimension value, masked per the requester, and the release recheck must
-- count the tags a note shows in the clear. Notes store no answer, so an
-- export may now hold a decision with no answer; it then holds no catalog
-- digest, and its release counts every tag of the catalog as shown in the
-- clear, as an export that kept no answer always did.
ALTER TABLE "page_export" DROP CONSTRAINT "page_export_masking";--> statement-breakpoint
ALTER TABLE "page_export" ADD CONSTRAINT "page_export_masking" CHECK ((cardinality("page_export"."answers") = 0 or "page_export"."masking" is not null) and ("page_export"."masking" is null or (jsonb_typeof("page_export"."masking") = 'object' and jsonb_typeof("page_export"."masking"->'unmasked') = 'array' and jsonb_typeof("page_export"."masking"->'masked') = 'array' and not jsonb_path_exists("page_export"."masking", '$."unmasked"[*]?(@.type() != "string")'::jsonpath) and not jsonb_path_exists("page_export"."masking", '$."masked"[*]?(@.type() != "string")'::jsonpath) and coalesce("page_export"."masking"->>'catalog', '') ~ '^([a-f0-9]{64})?$')));--> statement-breakpoint
-- An answer stored after a note's decision takes the catalog digest as the
-- first answer did: the note's decision names none.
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
        when e.masking is null or not (e.masking ? 'catalog') then coalesce(item->>'catalog','')
        when e.masking->>'catalog'=coalesce(item->>'catalog','') then e.masking->>'catalog'
        else '' end)
  where e.id=new.page_export_id;
  return null;
end $$;
--> statement-breakpoint
-- Only adds tags, and only to an export being rendered: a fold for any other
-- export is refused, so a note read whose decision cannot be kept fails.
create function public.page_export_note_masking(export_id uuid, item jsonb) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if jsonb_typeof(item) is distinct from 'object'
     or jsonb_typeof(item->'unmasked') is distinct from 'array'
     or jsonb_typeof(item->'masked') is distinct from 'array' then
    raise exception 'page_export_note_masking: a decision holds unmasked and masked lists'
      using errcode = 'check_violation';
  end if;
  update public.page_export e set
    masking=(case when e.masking ? 'catalog' then jsonb_build_object('catalog',e.masking->'catalog') else '{}'::jsonb end)
      || jsonb_build_object(
        'unmasked',(select coalesce(jsonb_agg(distinct tag order by tag),'[]'::jsonb) from (
          select jsonb_array_elements_text(coalesce(e.masking->'unmasked','[]'::jsonb))
          union select jsonb_array_elements_text(item->'unmasked')) t(tag)),
        'masked',(select coalesce(jsonb_agg(distinct tag order by tag),'[]'::jsonb) from (
          select jsonb_array_elements_text(coalesce(e.masking->'masked','[]'::jsonb))
          union select jsonb_array_elements_text(item->'masked')) t(tag)))
  where e.id=export_id and e.status='running';
  if not found then
    raise exception 'page_export_note_masking: only an export being rendered keeps a note decision'
      using errcode = 'insufficient_privilege';
  end if;
end $$;
--> statement-breakpoint
revoke all on function public.page_export_note_masking(uuid, jsonb) from public;
--> statement-breakpoint
grant execute on function public.page_export_note_masking(uuid, jsonb) to api_rw;
