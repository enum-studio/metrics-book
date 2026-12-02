select *
from "warehouse"."raw"."orders"
pivot (sum(amount) for customer_id in (1, 2))
