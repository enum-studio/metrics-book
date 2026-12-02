select
    cast({{ adapter_id('awkward', "line_id") }} as varchar) as order_line_id,
    cast({{ adapter_id('awkward', "order_id") }} as varchar) as order_id,
    cast({{ adapter_id('awkward', "product_id") }} as varchar) as product_id,
    cast({{ adapter_id('awkward', "variant_id") }} as varchar) as variant_id,
    cast(quantity as bigint) as quantity,
    cast(price as decimal(18, 4)) as list_unit_price_incl_vat_eur,
    cast(price as decimal(18, 4)) as unit_price_incl_vat_eur,
    cast(discount as decimal(18, 4)) as discount_incl_vat_eur,
    cast(0.25 as double precision) as vat_rate,
    cast(is_gift_card as boolean) as is_gift_card
from
    (
        values
            ('line_1', 'ord_1', null, null, 2, 120, 15, false),
            ('line_2', 'ord_2', 'product_1', 'variant_1', 1, 60, 0, false),
            ('line_3', 'ord_3', 'product_2', 'variant_2', 1, 25, 0, true),
            ('line_4', 'ord_4', 'product_1', 'variant_1', 1, 60, 0, false)
    ) as invented(
        line_id,
        order_id,
        product_id,
        variant_id,
        quantity,
        price,
        discount,
        is_gift_card
    )
