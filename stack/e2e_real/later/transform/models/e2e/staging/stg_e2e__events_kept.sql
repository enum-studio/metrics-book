{{
    config(
        materialized="materialized_view",
        enabled=target.type == "bigquery",
        on_configuration_change="apply",
    )
}}

select shop, count(*) as events, sum(amount) as amount
from {{ ref("stg_e2e__events") }}
group by shop
