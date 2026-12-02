select cast(id as integer) as k
from "warehouse"."raw"."orders"
union all
select id
from "warehouse"."raw"."orders"
