with
    variants as (select * from {{ ref("stg_products_base__variants") }}),

    products as (select * from {{ ref("stg_products_base__products") }}),

    variants_with_products as (
        select
            variants.variant_id,
            variants.product_id,
            products.product_title,
            products.product_category,
            products.product_subcategory,
            products.brand,
            products.is_gift_card,
            variants.sku,
            variants.size,
            variants.color,
            variants.list_price_incl_vat_eur,
            variants.unit_cost_excl_vat_eur,
            variants.is_active_variant,
            variants.variant_created_timestamp,
            -- A discontinued variant, or a gift card, is not on offer.
            variants.is_active_variant
            and not products.is_gift_card as is_variant_for_sale
        from variants
        left join products on variants.product_id = products.product_id
    ),

    final as (select * from variants_with_products)

select *
from final
