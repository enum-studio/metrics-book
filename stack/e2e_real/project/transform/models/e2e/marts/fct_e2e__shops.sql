{{ config(materialized="table") }}

select shop, events, amount
from {{ ref("int_e2e__merged_by_shop") }}
