-- The chain's records load makes raw_records.budget on every run, typed and empty
-- before the first budget, and mb check makes it from sources.yml. So this model
-- reads it as it is and never asks the warehouse whether it exists.
with
    source as (select * from {{ source("records", "budget") }}),
    final as (
        select
            cast(_record_id as {{ dbt.type_string() }}) as target_sk,
            _attach_metric as metric_name,
            cast('budget' as {{ dbt.type_string() }}) as series,
            cast(null as date) as month_start_date,
            cast(_period_start as date) as period_start_date,
            cast(_period_end as date) as period_end_date,
            _split_dimension as dimension_name,
            _split_value as dimension_value,
            cast(_record_id as {{ dbt.type_string() }}) as record_id,
            cast(
                case
                    when abs(value) <= 99999999999999.9999 then value
                end as {{ amount_type() }}
            ) as target_value
        from source
    )
select *
from final
