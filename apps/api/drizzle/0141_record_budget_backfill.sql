-- Backfill: a target may be set for a period that has already closed, when the
-- period has no live target. A closed period that has one stays immutable.
-- record_apply_unchecked is the only writer that turns it on, for one record's
-- inserts, on the decision inputs the api sends after Cerbos allowed the
-- backfill action; the triggers below read that setting and nothing else.
-- A person alone may backfill, and only an owner-edited period type.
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
  holder_ours boolean;
  allowed jsonb;
  backfilling boolean=coalesce(pg_catalog.current_setting('metrics_book.record_backfill',true),'')='on';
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
    elsif new.attach_from<closed_before and not backfilling then
      problem=pg_catalog.jsonb_build_object('code','records.period_closed','field','attach_from','value',closed_before,
        'rule','a period starting on or after '||closed_before||', the first day of the current month: a quarter or year that started earlier is closed too');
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
        -- A backfill fills a closed period that has no target at all. Any live
        -- record of the metric in that period, a total or a split value, even
        -- the same split dimension on another value, is a closed target, which
        -- no route changes or adds to: it would move the plan mart's number for
        -- a period that is closed. Records this same transaction wrote hold the
        -- period only for the rest of one batch, so a whole set of split values
        -- fills an empty period together. A row is ours when its writer is
        -- still in progress and visible to us: only this transaction (or one of
        -- its savepoints) writes rows nobody else can see. The caller cannot
        -- forge that, unlike a setting or an audit row.
        if backfilling and new.attach_from<closed_before then
          select pg_catalog.pg_xact_status(
              (((pg_catalog.pg_current_xact_id()::text::bigint>>32)<<32)|r.xmin::text::bigint)::text::xid8)='in progress'
            into holder_ours from public.record r where r.id=holder.id;
          if not coalesce(holder_ours,false) then
            problem=pg_catalog.jsonb_build_object('code','records.period_closed_has_target','field','attach_from',
              'value',holder.id,'rule','a closed period with no target to fill: a quarter or year that started '
                ||'before this month is closed, and holds a target when any month in it does, so a backfill of '
                ||'it is refused: '||holder_period);
          end if;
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
--> statement-breakpoint
create or replace function public.record_version_check() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare
  problem jsonb;
  starts date;
  closed_before date=pg_catalog.date_trunc('month',pg_catalog.clock_timestamp() at time zone 'UTC')::date;
  backfilling boolean=coalesce(pg_catalog.current_setting('metrics_book.record_backfill',true),'')='on';
begin
  select r.attach_from into starts from public.record r where r.id=new.record_id and r.attach_grain is not null;
  if starts<closed_before then
    -- Only the first version of a record that record_apply_unchecked is
    -- backfilling is written into a closed period. Every later version is an
    -- edit or a hide of a closed target.
    if backfilling and new.version>1 then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.period_closed_has_target','field','attach_from',
        'value',new.record_id,'rule','a closed period with no target to fill: record '||new.record_id||' holds it'));
    elsif not backfilling then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.period_closed','field','attach_from',
        'value',closed_before,'rule','a period starting on or after '||closed_before||', the first day of the current month: a quarter or year that started earlier is closed too'));
    end if;
  end if;
  -- A hide copies fields its type may since have outgrown; it adds no value to check.
  if new.hidden then return new; end if;
  problem=public.record_fields_problem((select r.type from public.record r where r.id=new.record_id),new.fields);
  if problem is not null then perform public.record_refuse(problem); end if;
  return new;
end $$;
revoke all on function public.record_version_check() from public;
--> statement-breakpoint
create or replace function public.record_apply_unchecked(principal_kind text,principal_id text,principal_roles text[],channel text,
  client text,credential_kind text,credential_id text,request uuid,decision text,operation text,type_name text,
  target_id uuid,target jsonb,fields jsonb,decision_inputs jsonb default null)
returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  declared public.record_type;
  existing public.record;
  latest public.record_version;
  next_version integer=1;
  session_ref text=case when credential_kind='session' then credential_id end;
  decided jsonb=case when decision_inputs is null then '{}'::jsonb
    else pg_catalog.jsonb_build_object('authorization',decision_inputs) end;
  -- A backfill of a closed period, as the api decided it under the backfill
  -- action. It is audited on both the allow and the deny.
  backfill boolean=coalesce(decision_inputs->>'backfill','')='true';
begin
  if not coalesce((principal_kind='service_account' and principal_id='alerts' and channel='alert_check'
      and principal_roles=array['alerts'] and credential_kind='alert_check' and credential_id=request::text and operation='create'
      and exists(select from public.record_type where name=type_name and attach is not null)
      and fields->>'status'='open' and exists(select from public.alert_check c where c.id=request and c.status='pending'))
    or (principal_kind='person' and credential_kind='session'
      and exists(select from public.session s join public."user" u on u.id=s.user_id
        where s.id=credential_id and u.id=principal_id and s.expires_at>pg_catalog.clock_timestamp() and not u.banned)
      and not exists(select from public.access_impersonation where target_session_id=credential_id))
    or (principal_kind='person' and credential_kind='oauth_grant' and credential_id=client and channel='mcp'
      and public.connector_grant_live(principal_id,credential_id))
    or (principal_kind='service_account' and principal_id<>'alerts' and credential_kind='api_key'
      and exists(select from public.service_account_api_key k where k.id::text=credential_id
        and k.account=principal_id and k.revoked_at is null and k.expires_at>pg_catalog.clock_timestamp()))
    or (principal_kind='service_account' and principal_id<>'alerts' and credential_kind='key_pair'
      and exists(select from public.service_account_key k where k.client_id='sa:'||principal_id
        and k.kid=credential_id and k.revoked_at is null)),false) then
    raise exception 'Live credential required' using errcode='42501',constraint='record_principal_check';
  end if;
  if decision_inputs is not null and pg_catalog.jsonb_typeof(decision_inputs)<>'object' then
    raise exception 'Decision inputs are an object' using errcode='22023';
  end if;
  if decision='deny' then
    if operation in ('edit','hide') then
      select * into existing from public.record r where r.id=target_id and r.type=type_name;
      target=case when found then pg_catalog.jsonb_build_object(
        'attach_metric',existing.attach_metric,'attach_from',existing.attach_from,
        'attach_to',existing.attach_to,'attach_grain',existing.attach_grain,'narrow',existing.narrow) end;
    end if;
    insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
      resource_kind,resource_id,decision,status,after)
    values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
      'record_'||operation,'record_type',type_name,'deny','forbidden',pg_catalog.jsonb_build_object('record_id',target_id)||decided
      ||case when backfill then pg_catalog.jsonb_build_object('backfill',true) else '{}'::jsonb end
      ||case when target is null then '{}'::jsonb else pg_catalog.jsonb_build_object(
        'attach_metric',target->'attach_metric','attach_from',target->'attach_from',
        'attach_to',target->'attach_to','attach_grain',target->'attach_grain',
        'narrow',coalesce(target->'narrow','{}'::jsonb)) end);
    return null;
  elsif decision is distinct from 'allow' then
    raise exception 'Unknown record decision' using errcode='22023';
  end if;
  select * into declared from public.record_type t where t.name=type_name;
  if backfill and not (principal_kind='person' and declared.edit='owner'
      and declared.attach->>'date' is not distinct from 'period') then
    perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.target_invalid','field','backfill','value',true,
      'rule','a person writing a period record of an owner-edited type'));
  end if;
  if operation='create' then
    existing.id=pg_catalog.gen_random_uuid();
    existing.entity_key=target->>'entity_key';
    existing.attach_metric=target->>'attach_metric';
    existing.attach_from=(target->>'attach_from')::date;
    existing.attach_to=(target->>'attach_to')::date;
    existing.attach_grain=target->>'attach_grain';
    existing.narrow=coalesce(target->'narrow','{}'::jsonb);
  elsif operation in ('edit','hide') then
    select * into existing from public.record r where r.id=target_id and r.type=type_name for update;
    if found then
      select * into latest from public.record_version v where v.record_id=existing.id order by v.version desc limit 1;
    end if;
    if not found or latest.hidden then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.record_unknown','field','id',
        'value',target_id,'rule','the id of a shown record of '||type_name));
    end if;
    if declared.edit='none' then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.edit_none','field','id',
        'value',target_id,'rule',type_name||' records do not change after they are written'));
    elsif declared.edit='own' and (existing.created_by<>principal_id or existing.created_by_kind<>principal_kind) then
      perform public.record_refuse(pg_catalog.jsonb_build_object('code','records.edit_own','field','id',
        'value',target_id,'rule','only the author of a '||type_name||' record changes it'));
    end if;
    next_version=latest.version+1;
    if operation='hide' then fields=latest.fields; end if;
  else
    raise exception 'Unknown record operation' using errcode='22023';
  end if;
  -- An owner-edited type is decided on its metric's tags. Without the inputs
  -- for this record's metric, and at least one owner or admin role the
  -- principal holds, nothing shows what the allow rested on.
  if declared.edit='owner' and (pg_catalog.jsonb_typeof(decision_inputs->'metric_tags') is distinct from 'array'
      or pg_catalog.jsonb_typeof(decision_inputs->'owners_from') is distinct from 'array'
      or pg_catalog.jsonb_typeof(decision_inputs->'matched_roles') is distinct from 'array'
      or decision_inputs->>'metric' is distinct from existing.attach_metric
      or pg_catalog.jsonb_array_length(decision_inputs->'matched_roles')=0
      or exists(select from pg_catalog.jsonb_array_elements(decision_inputs->'matched_roles') as m(v)
        where pg_catalog.jsonb_typeof(m.v)<>'string' or not (m.v#>>'{}')=any(coalesce(principal_roles,'{}')))) then
    raise exception 'Owner decision inputs required' using errcode='42501',constraint='record_owner_decision';
  end if;
  insert into public.audit_event(principal_kind,principal_id,roles,via,client_id,session_id,request_id,action,
    resource_kind,resource_id,decision,status,metrics,after)
  values(principal_kind,principal_id,coalesce(principal_roles,'{}'),channel,client,session_ref,request,
    'record_'||operation,'record',existing.id::text,'allow','ok',
    case when existing.attach_metric is not null then array[existing.attach_metric] end,
    pg_catalog.jsonb_build_object('type',type_name,'record_id',existing.id,'version',next_version,
      'entity_key',existing.entity_key,'attach_metric',existing.attach_metric,'attach_from',existing.attach_from,
      'attach_to',existing.attach_to,'narrow',existing.narrow)
      ||case when existing.attach_grain is null then '{}'::jsonb
        else pg_catalog.jsonb_build_object('attach_grain',existing.attach_grain) end
      ||case when backfill then pg_catalog.jsonb_build_object('backfill',true) else '{}'::jsonb end
      ||decided);
  -- The two record triggers read this setting for the next two inserts only:
  -- it is local to the transaction and reset below, so no later write in the
  -- same transaction inherits it.
  perform pg_catalog.set_config('metrics_book.record_backfill',case when backfill then 'on' else 'off' end,true);
  if operation='create' then
    insert into public.record(id,type,entity_key,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
    values(existing.id,type_name,existing.entity_key,existing.attach_metric,existing.attach_from,existing.attach_to,
      existing.attach_grain,existing.narrow,principal_id,principal_kind);
  end if;
  insert into public.record_version(record_id,version,fields,hidden,author)
  values(existing.id,next_version,fields,operation='hide',principal_id);
  perform pg_catalog.set_config('metrics_book.record_backfill','off',true);
  return pg_catalog.jsonb_build_object('id',existing.id,'version',next_version)
    ||case when backfill then pg_catalog.jsonb_build_object('backfill',true) else '{}'::jsonb end;
end $$;
revoke all on function public.record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb) from public;
