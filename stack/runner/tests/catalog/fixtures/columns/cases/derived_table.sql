with
    recent as (
        select picked.id as order_id, picked.amount, picked.customer_id
        from (select id, amount, customer_id from "warehouse"."raw"."orders") as picked
    )
select recent.order_id, recent.amount, totals.name_count
from recent
inner join
    (
        select id, count(name) as name_count
        from "warehouse"."raw"."customers"
        group by 1
    ) as totals
    on totals.id = recent.customer_id
