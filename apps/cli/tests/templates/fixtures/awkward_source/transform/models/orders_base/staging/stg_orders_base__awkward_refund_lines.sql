select
    cast({{ adapter_id('awkward', "null") }} as varchar) as refund_line_id,
    cast({{ adapter_id('awkward', "null") }} as varchar) as refund_dlt_id,
    cast({{ adapter_id('awkward', "null") }} as varchar) as order_line_id,
    cast(null as bigint) as refunded_quantity,
    cast(0 as decimal(18, 4)) as refund_incl_vat_eur,
    cast(0 as decimal(18, 4)) as refund_vat_eur
where false
