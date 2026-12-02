select
    orders.id as order_id,
    orders.customer_id,
    customers.name as customer_name,
    country
from "warehouse"."raw"."orders" as orders
inner join "warehouse"."raw"."customers" as customers
    on customers.id = orders.customer_id
