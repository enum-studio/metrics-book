select
    cast({{ adapter_id('awkward', "variant_id") }} as varchar) as variant_id,
    cast({{ adapter_id('awkward', "product_id") }} as varchar) as product_id,
    cast(variant_id as varchar) as sku,
    cast('one_size' as varchar) as size,
    cast('blue' as varchar) as color,
    cast(60 as decimal(18, 4)) as list_price_incl_vat_eur,
    cast(20 as decimal(18, 4)) as unit_cost_excl_vat_eur,
    cast(true as boolean) as is_active_variant,
    cast('2026-09-01 12:00:00' as timestamp) as variant_created_timestamp,
    cast('2026-09-01 12:00:00' as timestamp) as variant_updated_timestamp
from
    (values ('variant_1', 'product_1'), ('variant_2', 'product_2')) as invented(
        variant_id, product_id
    )
