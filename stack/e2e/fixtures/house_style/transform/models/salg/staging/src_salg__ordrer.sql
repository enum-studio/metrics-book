select
    cast(order_id as varchar) as order_id,
    is_test as er_test,
    cast(created_at as date) as order_dato,
    cast(created_at as timestamp) as order_tid
from {{ source("house_sample", "orders") }}
