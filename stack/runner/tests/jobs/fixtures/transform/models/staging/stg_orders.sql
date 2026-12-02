-- The fixture variable lets tests build a run whose net sales test fails.
with
    orders as (
        select
            cast('o1' as {{ dbt.type_string() }}) as order_id,
            cast(
                {{ var("fixture_net_sales") }} as numeric(18, 4)
            ) as net_sales_excl_vat_eur
        union all
        select
            cast('o2' as {{ dbt.type_string() }}) as order_id,
            cast(
                {{ var("fixture_net_sales") }} as numeric(18, 4)
            ) as net_sales_excl_vat_eur
    ),

    final as (select * from orders)

select *
from final
