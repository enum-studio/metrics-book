select
    cast({{ adapter_id('awkward', "'fulfillment_1'") }} as varchar) as fulfillment_id,
    cast({{ adapter_id('awkward', "'ord_1'") }} as varchar) as order_id,
    cast(null as timestamp) as fulfillment_created_timestamp,
    cast(null as date) as fulfillment_created_date,
    cast('invented' as varchar) as carrier,
    cast('pending' as varchar) as delivery_status,
    cast(null as date) as fulfillment_promised_delivery_date,
    cast(null as timestamp) as fulfillment_delivered_timestamp,
    cast(null as date) as fulfillment_delivered_date,
    cast(0 as decimal(18, 4)) as shipping_cost_excl_vat_eur,
    cast(0 as decimal(18, 4)) as packaging_cost_excl_vat_eur
