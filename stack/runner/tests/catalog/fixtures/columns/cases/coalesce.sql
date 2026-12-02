select coalesce(amount, discount) as net_amount
from "warehouse"."raw"."orders"
