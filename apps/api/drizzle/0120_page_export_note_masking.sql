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
--> statement-breakpoint
-- A budget refusal names the record that holds the period by id, grain and
-- dates, and its split by dimension, never by value: a split value is a
-- dimension value a policy tag may mask for the writer (0107 showed it).
create or replace function public.record_target_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  problem jsonb;
  unit interval;
  period_start date;
  closed_before date=pg_catalog.date_trunc('month',pg_catalog.clock_timestamp() at time zone 'UTC')::date;
  holder public.record;
  split_dimension text;
  holder_dimension text;
  holder_period text;
  allowed jsonb;
begin
  select * into declared from public.record_type t where t.name=new.type for key share;
  if not found then
    problem=pg_catalog.jsonb_build_object('code','records.type_unknown','field',null,'value',new.type,
      'rule','a record type the project declares');
  elsif declared.retired_at is not null then
    problem=pg_catalog.jsonb_build_object('code','records.type_retired','field',null,'value',new.type,
      'rule','a record type the project declares');
  elsif pg_catalog.jsonb_typeof(new.narrow) is distinct from 'object' then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','narrow','value',new.narrow,
      'rule','an object containing no split or one declared split key with a text value');
  elsif declared.key is not null then
    if new.entity_key is null or new.entity_key='' or new.attach_metric is not null or new.attach_from is not null
      or new.attach_to is not null or new.attach_grain is not null or new.narrow<>'{}'::jsonb then
      problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','entity_key','value',new.entity_key,
        'rule','a key of '||declared.entity||' and no attachment');
    end if;
  elsif new.entity_key is not null or new.attach_metric is null or new.attach_from is null then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_metric','value',new.attach_metric,
      'rule','a metric and a date, and no entity key');
  elsif pg_catalog.jsonb_typeof(declared.attach->'metrics')='array' and not exists(
    select from pg_catalog.jsonb_array_elements(declared.attach->'metrics') as m(v) where m.v->>'metric'=new.attach_metric) then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_metric','value',new.attach_metric,
      'rule','one of '||(select pg_catalog.string_agg(m.v->>'metric',', ') from pg_catalog.jsonb_array_elements(declared.attach->'metrics') as m(v)));
  elsif declared.attach->>'date' is distinct from 'period' and new.attach_grain is not null then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_grain','value',new.attach_grain,
      'rule','no grain: the type attaches to '||coalesce(declared.attach->>'date','a date'));
  elsif declared.attach->>'date'='point' and new.attach_to is not null then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
      'rule','no end date: the type attaches to one date');
  elsif declared.attach->>'date'='range' and (new.attach_to is null or new.attach_to<new.attach_from) then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
      'rule','an end date on or after attach_from');
  elsif declared.attach->>'date'='period' and (new.attach_grain is null or not coalesce(
      coalesce(declared.attach->'grains','["day","week","month","quarter","year"]'::jsonb) ? new.attach_grain,false)) then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_grain','value',new.attach_grain,
      'rule','one of '||(select pg_catalog.string_agg(g.v,', ') from pg_catalog.jsonb_array_elements_text(
        coalesce(declared.attach->'grains','["day","week","month","quarter","year"]'::jsonb)) as g(v)));
  elsif declared.attach->>'date'='period' then
    allowed=coalesce(declared.attach->'split_by'->new.attach_metric,'[]'::jsonb);
    -- A split value refuses, anywhere in it, general categories Cf and Co,
    -- Zs other than U+0020, fillers, braille blank and variation selectors,
    -- and a leading nonspacing mark (Mn), which has nothing to combine with.
    -- Postgres has no category function, so the ranges are those of Unicode
    -- 16.0.0, the version Postgres 18 ships, generated with the unicodedata
    -- module of Python 3.14. A test fails when the versions part. An
    -- unassigned code point is refused too: reserved default-ignorable code
    -- points render as nothing, so "DK" with one beside it looks like "DK".
    if new.narrow<>'{}'::jsonb and (
      (select pg_catalog.count(*) from pg_catalog.jsonb_object_keys(new.narrow))<>1
      or exists(select from pg_catalog.jsonb_each(new.narrow) n
        where not (allowed ? n.key) or pg_catalog.jsonb_typeof(n.value)<>'string'
          or pg_catalog.length(n.value#>>'{}') not between 1 and 200
          or not pg_catalog.unicode_assigned(n.value#>>'{}')
          or pg_catalog.normalize(n.value#>>'{}','NFC') collate pg_catalog.pg_unicode_fast <> (n.value#>>'{}')
          or (n.value#>>'{}') collate pg_catalog.pg_unicode_fast ~ U&'(^[[:space:]\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[[:space:]\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$|[[:cntrl:]\0001-\001F\007F-\009F])'
          or (n.value#>>'{}') collate pg_catalog.pg_unicode_fast ~ U&'[\00A0\00AD\034F\0600-\0605\061C\06DD\070F\0890-\0891\08E2\115F-\1160\1680\17B4-\17B5\180B-\180F\2000-\200F\202A-\202F\205F-\206F\2800\3000\3164\E000-\F8FF\FE00-\FE0F\FEFF\FFA0\FFF9-\FFFB\+0110BD\+0110CD\+013430-\+01343F\+01BCA0-\+01BCA3\+01D173-\+01D17A\+0E0000-\+0E007F\+0E0100-\+0E01EF\+0F0000-\+0FFFFD\+100000-\+10FFFD]'
          or (n.value#>>'{}') collate pg_catalog.pg_unicode_fast ~ (
            U&'^['
            ||U&'\0300-\036F\0483-\0487\0591-\05BD\05BF\05C1-\05C2\05C4-\05C5\05C7\0610-\061A\064B-\065F\0670'
            ||U&'\06D6-\06DC\06DF-\06E4\06E7-\06E8\06EA-\06ED\0711\0730-\074A\07A6-\07B0\07EB-\07F3\07FD'
            ||U&'\0816-\0819\081B-\0823\0825-\0827\0829-\082D\0859-\085B\0897-\089F\08CA-\08E1\08E3-\0902\093A'
            ||U&'\093C\0941-\0948\094D\0951-\0957\0962-\0963\0981\09BC\09C1-\09C4\09CD\09E2-\09E3\09FE\0A01-\0A02'
            ||U&'\0A3C\0A41-\0A42\0A47-\0A48\0A4B-\0A4D\0A51\0A70-\0A71\0A75\0A81-\0A82\0ABC\0AC1-\0AC5'
            ||U&'\0AC7-\0AC8\0ACD\0AE2-\0AE3\0AFA-\0AFF\0B01\0B3C\0B3F\0B41-\0B44\0B4D\0B55-\0B56\0B62-\0B63\0B82'
            ||U&'\0BC0\0BCD\0C00\0C04\0C3C\0C3E-\0C40\0C46-\0C48\0C4A-\0C4D\0C55-\0C56\0C62-\0C63\0C81\0CBC\0CBF'
            ||U&'\0CC6\0CCC-\0CCD\0CE2-\0CE3\0D00-\0D01\0D3B-\0D3C\0D41-\0D44\0D4D\0D62-\0D63\0D81\0DCA'
            ||U&'\0DD2-\0DD4\0DD6\0E31\0E34-\0E3A\0E47-\0E4E\0EB1\0EB4-\0EBC\0EC8-\0ECE\0F18-\0F19\0F35\0F37\0F39'
            ||U&'\0F71-\0F7E\0F80-\0F84\0F86-\0F87\0F8D-\0F97\0F99-\0FBC\0FC6\102D-\1030\1032-\1037\1039-\103A'
            ||U&'\103D-\103E\1058-\1059\105E-\1060\1071-\1074\1082\1085-\1086\108D\109D\135D-\135F\1712-\1714'
            ||U&'\1732-\1733\1752-\1753\1772-\1773\17B4-\17B5\17B7-\17BD\17C6\17C9-\17D3\17DD\180B-\180D\180F'
            ||U&'\1885-\1886\18A9\1920-\1922\1927-\1928\1932\1939-\193B\1A17-\1A18\1A1B\1A56\1A58-\1A5E\1A60\1A62'
            ||U&'\1A65-\1A6C\1A73-\1A7C\1A7F\1AB0-\1ABD\1ABF-\1ACE\1B00-\1B03\1B34\1B36-\1B3A\1B3C\1B42'
            ||U&'\1B6B-\1B73\1B80-\1B81\1BA2-\1BA5\1BA8-\1BA9\1BAB-\1BAD\1BE6\1BE8-\1BE9\1BED\1BEF-\1BF1'
            ||U&'\1C2C-\1C33\1C36-\1C37\1CD0-\1CD2\1CD4-\1CE0\1CE2-\1CE8\1CED\1CF4\1CF8-\1CF9\1DC0-\1DFF'
            ||U&'\20D0-\20DC\20E1\20E5-\20F0\2CEF-\2CF1\2D7F\2DE0-\2DFF\302A-\302D\3099-\309A\A66F\A674-\A67D'
            ||U&'\A69E-\A69F\A6F0-\A6F1\A802\A806\A80B\A825-\A826\A82C\A8C4-\A8C5\A8E0-\A8F1\A8FF\A926-\A92D'
            ||U&'\A947-\A951\A980-\A982\A9B3\A9B6-\A9B9\A9BC-\A9BD\A9E5\AA29-\AA2E\AA31-\AA32\AA35-\AA36\AA43'
            ||U&'\AA4C\AA7C\AAB0\AAB2-\AAB4\AAB7-\AAB8\AABE-\AABF\AAC1\AAEC-\AAED\AAF6\ABE5\ABE8\ABED\FB1E'
            ||U&'\FE00-\FE0F\FE20-\FE2F\+0101FD\+0102E0\+010376-\+01037A\+010A01-\+010A03\+010A05-\+010A06'
            ||U&'\+010A0C-\+010A0F\+010A38-\+010A3A\+010A3F\+010AE5-\+010AE6\+010D24-\+010D27\+010D69-\+010D6D'
            ||U&'\+010EAB-\+010EAC\+010EFC-\+010EFF\+010F46-\+010F50\+010F82-\+010F85\+011001\+011038-\+011046'
            ||U&'\+011070\+011073-\+011074\+01107F-\+011081\+0110B3-\+0110B6\+0110B9-\+0110BA\+0110C2'
            ||U&'\+011100-\+011102\+011127-\+01112B\+01112D-\+011134\+011173\+011180-\+011181\+0111B6-\+0111BE'
            ||U&'\+0111C9-\+0111CC\+0111CF\+01122F-\+011231\+011234\+011236-\+011237\+01123E\+011241\+0112DF'
            ||U&'\+0112E3-\+0112EA\+011300-\+011301\+01133B-\+01133C\+011340\+011366-\+01136C\+011370-\+011374'
            ||U&'\+0113BB-\+0113C0\+0113CE\+0113D0\+0113D2\+0113E1-\+0113E2\+011438-\+01143F\+011442-\+011444'
            ||U&'\+011446\+01145E\+0114B3-\+0114B8\+0114BA\+0114BF-\+0114C0\+0114C2-\+0114C3\+0115B2-\+0115B5'
            ||U&'\+0115BC-\+0115BD\+0115BF-\+0115C0\+0115DC-\+0115DD\+011633-\+01163A\+01163D\+01163F-\+011640'
            ||U&'\+0116AB\+0116AD\+0116B0-\+0116B5\+0116B7\+01171D\+01171F\+011722-\+011725\+011727-\+01172B'
            ||U&'\+01182F-\+011837\+011839-\+01183A\+01193B-\+01193C\+01193E\+011943\+0119D4-\+0119D7'
            ||U&'\+0119DA-\+0119DB\+0119E0\+011A01-\+011A0A\+011A33-\+011A38\+011A3B-\+011A3E\+011A47'
            ||U&'\+011A51-\+011A56\+011A59-\+011A5B\+011A8A-\+011A96\+011A98-\+011A99\+011C30-\+011C36'
            ||U&'\+011C38-\+011C3D\+011C3F\+011C92-\+011CA7\+011CAA-\+011CB0\+011CB2-\+011CB3\+011CB5-\+011CB6'
            ||U&'\+011D31-\+011D36\+011D3A\+011D3C-\+011D3D\+011D3F-\+011D45\+011D47\+011D90-\+011D91\+011D95'
            ||U&'\+011D97\+011EF3-\+011EF4\+011F00-\+011F01\+011F36-\+011F3A\+011F40\+011F42\+011F5A\+013440'
            ||U&'\+013447-\+013455\+01611E-\+016129\+01612D-\+01612F\+016AF0-\+016AF4\+016B30-\+016B36\+016F4F'
            ||U&'\+016F8F-\+016F92\+016FE4\+01BC9D-\+01BC9E\+01CF00-\+01CF2D\+01CF30-\+01CF46\+01D167-\+01D169'
            ||U&'\+01D17B-\+01D182\+01D185-\+01D18B\+01D1AA-\+01D1AD\+01D242-\+01D244\+01DA00-\+01DA36'
            ||U&'\+01DA3B-\+01DA6C\+01DA75\+01DA84\+01DA9B-\+01DA9F\+01DAA1-\+01DAAF\+01E000-\+01E006'
            ||U&'\+01E008-\+01E018\+01E01B-\+01E021\+01E023-\+01E024\+01E026-\+01E02A\+01E08F\+01E130-\+01E136'
            ||U&'\+01E2AE\+01E2EC-\+01E2EF\+01E4EC-\+01E4EF\+01E5EE-\+01E5EF\+01E8D0-\+01E8D6\+01E944-\+01E94A'
            ||U&'\+0E0100-\+0E01EF'
            ||']'))) then
      problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','narrow','value',new.narrow,
        'rule','a total ({}) or one non-empty text value of at most 200 characters, with no leading or trailing whitespace or control characters, in NFC and without format characters, fillers or variation selectors, private-use characters, spaces other than U+0020, unassigned code points or a leading combining mark, for: '
          ||coalesce((select pg_catalog.string_agg(d.v,', ') from pg_catalog.jsonb_array_elements_text(allowed) as d(v)),'no split keys'));
    end if;
  elsif declared.attach->>'date' is distinct from 'period' and exists(select from pg_catalog.jsonb_each(new.narrow) n
    where not coalesce(declared.attach->'narrow_by' ? n.key,false) or pg_catalog.jsonb_typeof(n.value)<>'string') then
    problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','narrow','value',new.narrow,
      'rule','text values for '||coalesce((select pg_catalog.string_agg(d.v,', ')
        from pg_catalog.jsonb_array_elements_text(declared.attach->'narrow_by') as d(v)),'no dimension'));
  end if;
  if problem is null and declared.attach->>'date'='period' then
    unit=case new.attach_grain when 'day' then interval '1 day' when 'week' then interval '1 week'
      when 'month' then interval '1 month' when 'quarter' then interval '3 months' else interval '1 year' end;
    period_start=pg_catalog.date_trunc(new.attach_grain,new.attach_from::timestamp)::date;
    if new.attach_from<>period_start then
      problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_from','value',new.attach_from,
        'rule','the first day of a '||new.attach_grain||case new.attach_grain when 'day' then ''
          when 'week' then ', a Monday' when 'month' then ', the 1st' when 'quarter' then ', 1 Jan, 1 Apr, 1 Jul or 1 Oct'
          else ', 1 Jan' end||': '||period_start);
    elsif new.attach_to is distinct from (period_start+unit)::date-1 then
      problem=pg_catalog.jsonb_build_object('code','records.target_invalid','field','attach_to','value',new.attach_to,
        'rule','the last day of the '||new.attach_grain||' from '||new.attach_from||': '||((period_start+unit)::date-1));
    elsif new.attach_from<closed_before then
      problem=pg_catalog.jsonb_build_object('code','records.period_closed','field','attach_from','value',closed_before,
        'rule','a period starting on or after '||closed_before||', the first day of the current month');
    elsif pg_catalog.current_setting('transaction_isolation')<>'read committed' then
      -- The lookup below must see every committed period, which a snapshot
      -- older than the lock hides. SERIALIZABLE does not fail an overlapping
      -- pair against an autocommit writer, so only READ COMMITTED is allowed.
      raise exception 'Period records are written under READ COMMITTED'
        using errcode='25000',constraint='record_period_isolation';
    else
      -- One writer at a time per type and metric, so two creates cannot both
      -- find the period free.
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.jsonb_build_array('record_period',new.type,new.attach_metric)::text,0));
      select n.key into split_dimension from pg_catalog.jsonb_each_text(new.narrow) n;
      -- Member keys keep one spelling across periods. Builtin Unicode
      -- folding must not inherit the cluster's libc locale.
      if split_dimension is not null then
        select r.* into holder from public.record r
          where r.type=new.type and r.attach_metric=new.attach_metric
            and r.narrow ? split_dimension
            and (r.narrow->>split_dimension) collate pg_catalog.pg_unicode_fast
              is distinct from (new.narrow->>split_dimension)
            and pg_catalog.casefold(pg_catalog.normalize(r.narrow->>split_dimension,'NFKC') collate pg_catalog.pg_unicode_fast)
              =pg_catalog.casefold(pg_catalog.normalize(new.narrow->>split_dimension,'NFKC') collate pg_catalog.pg_unicode_fast)
            and not coalesce((select v.hidden from public.record_version v where v.record_id=r.id
              order by v.version desc limit 1),true)
          order by r.attach_from,r.id limit 1;
        if found then
          problem=pg_catalog.jsonb_build_object('code','records.split_value_case','field','narrow','value',holder.id,
            'rule','one NFKC casefold spelling per live split value across all periods: record '
              ||holder.id||' holds the '||holder.attach_grain||' from '||holder.attach_from
              ||' to '||holder.attach_to||', split by '||split_dimension
              ||' on a value that differs from yours only in case or width',
            'suggestion','Send the '||split_dimension||' value exactly as record '||holder.id
              ||' spells it: read that record, then copy its narrow.'||split_dimension||'.');
          perform public.record_refuse(problem);
        end if;
      end if;
      for holder in
        select r.* from public.record r
          where r.type=new.type and r.attach_metric=new.attach_metric
            and r.attach_from<=new.attach_to and r.attach_to>=new.attach_from
            and not coalesce((select v.hidden from public.record_version v where v.record_id=r.id
              order by v.version desc limit 1),true)
          order by r.attach_from,r.id
      loop
        select n.key into holder_dimension from pg_catalog.jsonb_each_text(holder.narrow) n;
        holder_period='record '||holder.id||' holds the '||holder.attach_grain||' from '
          ||holder.attach_from||' to '||holder.attach_to
          ||coalesce(', split by '||holder_dimension,' as a total');
        if (split_dimension is null)<>(holder_dimension is null) then
          problem=pg_catalog.jsonb_build_object('code','records.split_and_total','field','narrow','value',holder.id,
            'rule','one budget level per metric and period: '||holder_period);
        elsif split_dimension is distinct from holder_dimension then
          problem=pg_catalog.jsonb_build_object('code','records.split_conflict','field','narrow','value',holder.id,
            'rule','one split dimension per metric and period: '||holder_period);
        elsif holder.attach_grain<>new.attach_grain or holder.attach_from<>new.attach_from then
          problem=pg_catalog.jsonb_build_object('code','records.period_overlaps','field','attach_from','value',holder.id,
            'rule','aligned periods for every split value: '||holder_period);
        elsif holder.narrow=new.narrow then
          problem=pg_catalog.jsonb_build_object('code','records.period_taken','field','attach_from','value',holder.id,
            'rule','one record per metric, period and split value: '||holder_period);
        end if;
        exit when problem is not null;
      end loop;
    end if;
  end if;
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
--> statement-breakpoint
revoke all on function public.record_target_check() from public;
