select id as k
from "warehouse"."raw"."orders"
union all
(
    select cast(id as integer)
    from "warehouse"."raw"."orders"
    union all
    select id
    from "warehouse"."raw"."customers"
)
