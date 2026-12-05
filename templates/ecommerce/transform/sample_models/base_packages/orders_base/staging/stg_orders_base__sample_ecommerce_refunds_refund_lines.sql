with
    source as (select * from {{ source("sample_ecommerce", "refunds") }}),

    -- The refund holds its lines as a JSON list: one row per line.
    refund_lines as (
        {{ unnest_json_array("source", "refund_lines", ["refund_id"]) }}
    ),

    renamed as (
        select
            {{ dbt_utils.generate_surrogate_key(["refund_id", "element_position"]) }}
            as refund_line_id,
            cast(refund_id as {{ dbt.type_string() }}) as refund_id,
            {{ json_value_text("element", "order_line_id") }} as order_line_id,
            cast(
                {{ json_value_text("element", "quantity") }} as {{ dbt.type_bigint() }}
            ) as refunded_quantity,
            cast(
                {{ json_value_text("element", "subtotal") }} as {{ amount_type() }}
            ) as refund_incl_vat_eur,
            cast(
                {{ json_value_text("element", "total_tax") }} as {{ amount_type() }}
            ) as refund_vat_eur
        from refund_lines
    ),

    final as (select * from renamed)

select *
from final
