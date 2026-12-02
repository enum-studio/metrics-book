with

    source as (select * from {{ source("sample_ecommerce", "complaints") }}),

    renamed as (
        select
            cast(complaint_id as {{ dbt.type_string() }}) as complaint_id,
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            {{ utc_timestamp("created_at") }} as complaint_created_timestamp,
            cast({{ utc_timestamp("created_at") }} as date) as complaint_created_date,
            category as complaint_category,
            contact_channel,
            {{ utc_timestamp("first_response_at") ~ " " -}}
            as complaint_first_responded_timestamp,
            {{ utc_timestamp("resolved_at") }} as complaint_resolved_timestamp
        from source
    ),

    final as (select * from renamed)

select *
from final
