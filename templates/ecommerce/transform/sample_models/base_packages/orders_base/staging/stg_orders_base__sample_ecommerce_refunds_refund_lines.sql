with
    source as (select * from {{ source("sample_ecommerce", "refunds__refund_lines") }}),

    renamed as (
        select
            cast(_dlt_id as {{ dbt.type_string() }}) as refund_line_id,
            cast(_dlt_parent_id as {{ dbt.type_string() }}) as refund_dlt_id,
            cast(order_line_id as {{ dbt.type_string() }}) as order_line_id,
            quantity as refunded_quantity,
            subtotal as refund_incl_vat_eur,
            total_tax as refund_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
