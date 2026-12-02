with
    source as (select * from {{ source("sample_ecommerce", "variants") }}),

    renamed as (
        select
            cast(variant_id as {{ dbt.type_string() }}) as variant_id,
            cast(product_id as {{ dbt.type_string() }}) as product_id,
            sku,
            size,
            color,
            price as list_price_incl_vat_eur,
            unit_cost as unit_cost_excl_vat_eur,
            is_active as is_active_variant,
            {{ utc_timestamp("created_at") }} as variant_created_timestamp,
            {{ utc_timestamp("updated_at") }} as variant_updated_timestamp
        from source
    ),

    final as (select * from renamed)

select *
from final
