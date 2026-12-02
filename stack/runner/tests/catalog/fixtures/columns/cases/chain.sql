with
    renamed as (select id as order_id from "warehouse"."raw"."orders"),
    typed as (select cast(order_id as varchar) as order_id from renamed),
    again as (select order_id as order_key from renamed)
select typed.order_id, again.order_key
from typed
inner join again on typed.order_id = cast(again.order_key as varchar)
