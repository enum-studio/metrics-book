with
    source as (select * from {{ source("sample_ecommerce", "products") }}),

    renamed as (
        select
            cast(product_id as {{ dbt.type_string() }}) as product_id,
            title as product_title,
            category as product_category,
            subcategory as product_subcategory,
            brand,
            is_gift_card,
            {{ utc_timestamp("created_at") }} as product_created_timestamp,
            {{ utc_timestamp("updated_at") }} as product_updated_timestamp
        from source
    ),

    final as (select * from renamed)

select *
from final
