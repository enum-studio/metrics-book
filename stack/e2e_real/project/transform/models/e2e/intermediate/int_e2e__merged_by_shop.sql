{{ config(materialized="view") }}

select shop, count(*) as events, sum(amount) as amount
from {{ ref("fct_e2e__merged") }}
group by shop
