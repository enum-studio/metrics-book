with

    source as (select * from {{ source("sample_ecommerce", "budget") }}),

    renamed as (
        select
            metric as metric_name,
            -- The sample source holds the shop's budget only; a forecast would
            -- be another series beside it.
            'budget' as series,
            month_start_date,
            value as target_value
        from source
    ),

    keyed as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["metric_name", "series", "month_start_date"]
                )
            }} as target_sk, metric_name, series, month_start_date, target_value
        from renamed
    ),

    final as (select * from keyed)

select *
from final
