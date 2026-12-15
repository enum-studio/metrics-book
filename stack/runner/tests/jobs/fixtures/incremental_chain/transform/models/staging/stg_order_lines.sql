select
    order_line_id,
    cast(order_date as date) as order_date,
    customer_id,
    customer_email,
    city,
    cast(net_sales_eur as decimal(18, 2)) as net_sales_eur,
    cast(cost_eur as decimal(18, 2)) as cost_eur,
    cast(loaded_timestamp as timestamp) as loaded_timestamp
from {{ source("fixture_shop", "order_lines") }}
