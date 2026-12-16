with
    orders as (
        select *
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a mart.
        where not is_test_order and shipping_city_id is not null
    ),

    shipping_cities as (
        select
            shipping_city_id,
            max(shipping_city) as shipping_city,
            max(shipping_country_code) as shipping_country_code,
            -- Two decimals are about a kilometre: a city with one order never
            -- shows where that customer lives.
            cast(
                round(
                    cast(avg(shipping_latitude) as {{ amount_type() }}), 2
                ) as {{ double_type() }}
            ) as latitude,
            cast(
                round(
                    cast(avg(shipping_longitude) as {{ amount_type() }}), 2
                ) as {{ double_type() }}
            ) as longitude
        from orders
        group by 1
    ),

    final as (select * from shipping_cities)

select *
from final
