select
    cast({{ adapter_id('awkward', "product_id") }} as varchar) as product_id,
    cast('Invented item' as varchar) as product_title,
    cast('custom' as varchar) as product_category,
    cast('custom' as varchar) as product_subcategory,
    cast('Invented' as varchar) as brand,
    cast(is_gift_card as boolean) as is_gift_card,
    cast('2026-09-01 12:00:00' as timestamp) as product_created_timestamp,
    cast('2026-09-01 12:00:00' as timestamp) as product_updated_timestamp
from
    (values ('product_1', false), ('product_2', true)) as invented(
        product_id, is_gift_card
    )
