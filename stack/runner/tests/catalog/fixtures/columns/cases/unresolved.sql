select
    orders.id,
    id as ambiguous_id
from "warehouse"."raw"."orders" as orders
inner join "warehouse"."raw"."customers" as customers
    on customers.id = orders.customer_id
