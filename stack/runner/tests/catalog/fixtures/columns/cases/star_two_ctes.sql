with
    first as (select * from "warehouse"."raw"."orders"),
    second as (select * from first)
select *
from second
