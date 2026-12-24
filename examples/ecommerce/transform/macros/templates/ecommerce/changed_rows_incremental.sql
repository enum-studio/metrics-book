{#
    The incremental strategy `changed_rows` (incremental_strategy: changed_rows).

    For a model whose logic looks across history, such as a daily grid with a
    running window, filtering its inputs to the new days gives wrong numbers.
    dbt builds the whole query into a temporary relation, and this strategy
    writes only the rows that differ from the stored table: it deletes the rows
    the build no longer gives and inserts the ones it does not hold. The table
    then equals a full rebuild however late a source row arrived, with no
    look-back window to choose. It saves writing, not computing.

    unique_key is one column, tested unique and not_null. Whole rows are
    compared as multisets, so a duplicated key still reaches the unique test.

    A column removed or given another type is refused: a full refresh rebuilds
    the table with the new columns (docs/standards/performance.md, Builds). One
    case passes: a DECIMAL(38,9) column, as a mart built in BigQuery has after a
    move to duckdb, stays as it is when every value of the new decimal fits it
    exactly.

    The two statements are outside sqlfmt, which formats queries only: the
    first one's semicolon is written {{ ';' }} because sqlfmt refuses a file
    that holds two statements.
#}
{% macro get_incremental_changed_rows_sql(arg_dict) %}
    {%- set target = arg_dict["target_relation"] -%}
    {%- set built = arg_dict["temp_relation"] -%}
    {%- set key = arg_dict["unique_key"] -%}
    {%- if key is not string -%}
        {{
            exceptions.raise_compiler_error(
                "incremental_strategy changed_rows needs a unique_key of one column"
            )
        }}
    {%- endif -%}

    {#- A column the model no longer gives, or gives as another type, would stay
        as it was: money would be cast to the old type. -#}
    {%- set built_types = {} -%}
    {%- for column in adapter.get_columns_in_relation(built) -%}
        {%- do built_types.update({column.name: column.data_type}) -%}
    {%- endfor -%}
    {%- for column in adapter.get_columns_in_relation(target) -%}
        {%- set made = built_types.get(column.name) -%}
        {%- set digits = modules.re.match(
            "^DECIMAL\\((\\d+),(\\d+)\\)$", made or ""
        ) -%}
        {#- BigQuery's NUMERIC: 29 digits before the point and nine after. -#}
        {%- set holds_it = (
            column.data_type == "DECIMAL(38,9)"
            and digits
            and digits.group(2) | int <= 9
            and digits.group(1) | int - digits.group(2) | int <= 29
        ) -%}
        {%- if made != column.data_type and not holds_it -%}
            {{
                exceptions.raise_compiler_error(
                    "column "
                    ~ column.name
                    ~ " of "
                    ~ target.identifier
                    ~ " was removed or changed type. Rebuild it from scratch with"
                    ~ " dbt's --full-refresh; on a deployment: mbr run chain"
                    ~ " --args '{\"full_refresh\": true, \"select\": \""
                    ~ target.identifier
                    ~ " +"
                    ~ target.identifier
                    ~ ",config.materialized:table +"
                    ~ target.identifier
                    ~ ",config.materialized:view\"}'"
                    ~ " (docs/standards/performance.md, Builds)."
                )
            }}
        {%- endif -%}
    {%- endfor -%}

    {%- set columns = get_quoted_csv(
        arg_dict["dest_columns"] | map(attribute="name")
    ) -%}

    -- fmt: off
    delete from {{ target }}
    where
        {{ key }} in (
            select {{ key }}
            from
                (
                    (
                        select {{ columns }}
                        from {{ target }}
                        except all
                        select {{ columns }}
                        from {{ built }}
                    )
                    union all
                    (
                        select {{ columns }}
                        from {{ built }}
                        except all
                        select {{ columns }}
                        from {{ target }}
                    )
                ) as differing_rows
        ){{ ';' }}

    insert into {{ target }} ({{ columns }})
    select {{ columns }}
    from {{ built }} as built_rows
    where
        not exists (
            select 1
            from {{ target }} as kept_rows
            where kept_rows.{{ key }} = built_rows.{{ key }}
        )
    -- fmt: on
{% endmacro %}
