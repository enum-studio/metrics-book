select
    cast({{ adapter_id('awkward', "return_id") }} as varchar) as return_id,
    cast({{ adapter_id('awkward', "order_id") }} as varchar) as order_id,
    cast({{ adapter_id('awkward', "order_line_id") }} as varchar) as order_line_id,
    cast('2026-10-02 12:00:00' as timestamp) as return_requested_timestamp,
    cast('2026-10-02' as date) as return_requested_date,
    cast(null as timestamp) as return_received_timestamp,
    cast(1 as bigint) as returned_quantity,
    cast('changed_mind' as varchar) as return_reason,
    cast('requested' as varchar) as return_status,
    cast('refund' as varchar) as return_resolution,
    cast(0 as decimal(18, 4)) as return_shipping_cost_excl_vat_eur,
    cast(0 as decimal(18, 4)) as return_handling_cost_excl_vat_eur
from
    (
        values ('return_1', 'ord_2', 'line_2'), ('return_2', 'ord_1', 'line_1')
    ) as invented(return_id, order_id, order_line_id)
