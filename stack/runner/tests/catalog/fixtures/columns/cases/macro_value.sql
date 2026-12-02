select id, {{ var("column") }} as picked
from "warehouse"."raw"."orders"
