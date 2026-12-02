select
    cast({{ adapter_id('awkward', "'refund_1'") }} as varchar) as refund_id,
    cast({{ adapter_id('awkward', "'refund_1'") }} as varchar) as refund_dlt_id,
    cast({{ adapter_id('awkward', "'ord_1'") }} as varchar) as order_id,
    cast('2026-10-02 12:00:00' as timestamp) as refund_created_timestamp,
    cast('2026-10-02' as date) as refund_created_date,
    cast('goodwill' as varchar) as refund_reason,
    cast(5 as decimal(18, 4)) as shipping_refund_incl_vat_eur
