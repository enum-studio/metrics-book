with recursive
    days as (
        select cast((select min(created_at) from "warehouse"."raw"."orders") as date) as day
        union all
        select cast(day + interval '1 day' as date)
        from days
        where day < (select max(created_at) from "warehouse"."raw"."orders")
    )
select day from days
