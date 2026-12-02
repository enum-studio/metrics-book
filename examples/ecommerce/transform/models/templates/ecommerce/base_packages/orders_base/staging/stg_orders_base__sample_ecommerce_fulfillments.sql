{%- set utc = utc_timestamp -%}
with
    source as (select * from {{ source("sample_ecommerce", "fulfillments") }}),

    renamed as (
        select
            cast(fulfillment_id as {{ dbt.type_string() }}) as fulfillment_id,
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            {{ utc("created_at") }} as fulfillment_created_timestamp,
            cast({{ utc("created_at") }} as date) as fulfillment_created_date,
            carrier,
            status as delivery_status,
            promised_delivery_date as fulfillment_promised_delivery_date,
            {{ utc("delivered_at") }} as fulfillment_delivered_timestamp,
            cast({{ utc("delivered_at") }} as date) as fulfillment_delivered_date,
            shipping_cost as shipping_cost_excl_vat_eur,
            packaging_cost as packaging_cost_excl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
