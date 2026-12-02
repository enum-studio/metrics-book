with
    source as (
        select * from {{ source("sample_ecommerce", "orders__discount_codes") }}
    ),

    renamed as (
        select
            cast(_dlt_id as {{ dbt.type_string() }}) as order_discount_code_id,
            cast(_dlt_parent_id as {{ dbt.type_string() }}) as order_dlt_id,
            code as discount_code,
            type as discount_code_type,
            amount as discount_code_amount_incl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
