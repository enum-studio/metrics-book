select
    id,
    row_number() over (partition by customer_id order by created_at) as order_rank
from "warehouse"."raw"."orders"
