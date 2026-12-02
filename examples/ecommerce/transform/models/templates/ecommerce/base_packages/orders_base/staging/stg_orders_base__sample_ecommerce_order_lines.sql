with
    source as (select * from {{ source("sample_ecommerce", "order_lines") }}),

    renamed as (
        select
            cast(order_line_id as {{ dbt.type_string() }}) as order_line_id,
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            cast(product_id as {{ dbt.type_string() }}) as product_id,
            cast(variant_id as {{ dbt.type_string() }}) as variant_id,
            quantity,
            original_unit_price as list_unit_price_incl_vat_eur,
            unit_price as unit_price_incl_vat_eur,
            total_discount as discount_incl_vat_eur,
            vat_rate,
            is_gift_card
        from source
    ),

    final as (select * from renamed)

select *
from final
