{{ config(tags=["template:ecommerce"]) }}

with
    targets as (select * from {{ ref("fct_planning_base__daily_targets") }}),
    counts as (
        select
            metric_name,
            series,
            target_date,
            dimension_name,
            dimension_value,
            count(*) as number_of_targets
        from targets
        group by 1, 2, 3, 4, 5
    ),
    final as (select * from counts where number_of_targets != 1)
select *
from final
