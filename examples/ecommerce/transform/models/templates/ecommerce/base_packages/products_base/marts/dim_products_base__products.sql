with
    products as (
        select
            product_id,
            product_title,
            product_category,
            product_subcategory,
            brand,
            is_gift_card,
            product_created_timestamp
        from {{ ref("stg_products_base__products") }}
    ),

    final as (select * from products)

select *
from final
