select id as k, cast(amount as integer) as amount
from "warehouse"."raw"."orders"
union all
select customer_id, discount
from "warehouse"."raw"."orders"
