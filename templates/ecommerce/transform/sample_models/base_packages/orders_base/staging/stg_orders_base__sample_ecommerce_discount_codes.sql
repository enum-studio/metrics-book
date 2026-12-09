with
    source as (select * from {{ source("sample_ecommerce", "orders") }}),

    -- The order holds its codes as a JSON list: one row per code.
    discount_codes as (
        {{ unnest_json_array("source", "discount_codes", ["order_id"]) }}
    ),

    renamed as (
        select
            {{ dbt_utils.generate_surrogate_key(["order_id", "element_position"]) }}
            as order_discount_code_id,
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            {{ json_value_text("element", "code") }} as discount_code,
            {{ json_value_text("element", "type") }} as discount_code_type,
            cast(
                {{ json_value_text("element", "amount") }} as {{ amount_type() }}
            ) as discount_code_amount_incl_vat_eur
        from discount_codes
    ),

    final as (select * from renamed)

select *
from final
