-- The kit render's request (mb kit preview): the manual trigger only, only the
-- keys target and sizes, a target held to the job's own pattern (no empty, "."
-- or ".." segment) and at most 200 characters, and sizes from the four the
-- render shoots. Every other job keeps the body 0020 gave it.
CREATE OR REPLACE FUNCTION public.ops_job_args_valid("job" text,"args" jsonb,"trigger" text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
SELECT coalesce(case when "job" in ('ops_explain','ops_disk','bench','rollback','restore_test','backup','kit_preview') and jsonb_typeof("args") <> 'object' then false else case "job"
        when 'ops_explain' then "trigger" = 'manual' and jsonb_typeof("args") = 'object'
          and char_length("args"->>'target') <= 256 and (
            ("args"->>'target' ~ '^query:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              and "args" ?& array['target','dataset']
              and "args" - array['target','dataset'] = '{}'::jsonb
              and jsonb_typeof("args"->'dataset') = 'string'
              and "args"->>'dataset' ~ '^(?!\.+$)[A-Za-z0-9_.-]{1,128}$')
            or ("args"->>'target' ~ '^model:model\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*(\.v[0-9]+)?$'
              and "args" ? 'target' and "args" - 'target' = '{}'::jsonb))
        when 'ops_disk' then "trigger" = 'manual' and "args" = '{}'::jsonb
        when 'rollback' then "trigger" = 'manual' and ("args" = '{}'::jsonb or (
          "args" ? 'expected_run_id' and "args" - 'expected_run_id' = '{}'::jsonb
          and ("args"->'expected_run_id' = 'null'::jsonb or (
            jsonb_typeof("args"->'expected_run_id') = 'string'
            and "args"->>'expected_run_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))))
        when 'bench' then "trigger" = 'bench' and "args" ? 'scale'
          and "args" - 'scale' = '{}'::jsonb
          and case when jsonb_typeof("args"->'scale') = 'number'
            then ("args"->>'scale')::numeric > 0 and ("args"->>'scale')::numeric <= 10 else false end
        when 'backup' then "trigger" in ('manual','schedule') and "args" = '{}'::jsonb
        when 'restore_test' then "trigger" in ('manual','schedule') and (
          ("trigger" = 'schedule' and "args" = '{}'::jsonb) or (
            "args" ? 'backup_id' and "args" - 'backup_id' = '{}'::jsonb
            and jsonb_typeof("args"->'backup_id') = 'string'
            and char_length("args"->>'backup_id') <= 80
            and "args"->>'backup_id' ~ '^(latest|([0-9]{4}((0[13578]|1[02])(0[1-9]|[12][0-9]|3[01])|(0[469]|11)(0[1-9]|[12][0-9]|30)|02(0[1-9]|1[0-9]|2[0-8]))|([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)0229)T([01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'))
        when 'kit_preview' then "trigger" = 'manual' and "args" ? 'target'
          and "args" - array['target','sizes'] = '{}'::jsonb
          and jsonb_typeof("args"->'target') = 'string'
          and char_length("args"->>'target') <= 200
          and "args"->>'target' ~ '^[A-Za-z0-9_][A-Za-z0-9_./\[\]-]{0,199}$'
          and "args"->>'target' !~ '(^|/)(\.{1,2})?(/|$)'
          and (not "args" ? 'sizes' or (
            jsonb_typeof("args"->'sizes') = 'array'
            and jsonb_array_length("args"->'sizes') between 1 and 4
            and "args"->'sizes' <@ '["1920x1080","1280x800","768x1024","375x812"]'::jsonb))
        else true end end, false);
$$;
