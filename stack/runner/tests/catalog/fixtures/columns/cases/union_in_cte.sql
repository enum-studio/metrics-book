with
    keys as (
        select id as k from "warehouse"."raw"."orders"
        union all
        select customer_id from "warehouse"."raw"."orders"
        union all
        select id from "warehouse"."raw"."customers"
    )
select k from keys
