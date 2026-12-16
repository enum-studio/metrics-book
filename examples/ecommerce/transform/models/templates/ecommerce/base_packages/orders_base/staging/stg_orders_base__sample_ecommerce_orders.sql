with
    source as (select * from {{ source("sample_ecommerce", "orders") }}),

    renamed as (
        select
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            order_number,
            cast(customer_id as {{ dbt.type_string() }}) as customer_id,
            {{ utc_timestamp("created_at") }} as order_created_timestamp,
            cast({{ utc_timestamp("created_at") }} as date) as order_created_date,
            {{ utc_timestamp("updated_at") }} as order_updated_timestamp,
            sales_channel,
            sales_channel in ('web', 'app') as is_online_shop_order,
            cast(location_id as {{ dbt.type_string() }}) as location_id,
            landing_utm_source,
            landing_utm_medium,
            landing_utm_campaign,
            upper(currency) as currency_code,
            upper(shipping_country_code) as shipping_country_code,
            {{ dbt.concat(["upper(shipping_country_code)", "'-'", "shipping_city"]) }}
            as shipping_city_id,
            shipping_city,
            shipping_latitude,
            shipping_longitude,
            lower(financial_status) as financial_status,
            lower(fulfillment_status) as fulfillment_status,
            {{ utc_timestamp("cancelled_at") }} as order_cancelled_timestamp,
            cancelled_at is not null as is_cancelled_order,
            cancel_reason as cancellation_reason,
            is_test as is_test_order,
            subtotal_price as subtotal_incl_vat_eur,
            total_discounts as discounts_incl_vat_eur,
            total_shipping_price as shipping_price_incl_vat_eur,
            total_tax as vat_eur,
            total_price as order_total_incl_vat_eur,
            transaction_fee as transaction_fee_excl_vat_eur
        from source
    ),

    -- Store and marketplace orders do not come from a visit to the web shop, so
    -- their channel says they have no tracked visit.
    with_channel as (
        select
            *,
            {{ channel_from_utm_medium("landing_utm_medium", "is_online_shop_order") }}
            as channel
        from renamed
    ),

    with_ad_order as (
        select
            *, coalesce(channel in ('paid_search', 'paid_social'), false) as is_ad_order
        from with_channel
    ),

    final as (select * from with_ad_order)

select *
from final
