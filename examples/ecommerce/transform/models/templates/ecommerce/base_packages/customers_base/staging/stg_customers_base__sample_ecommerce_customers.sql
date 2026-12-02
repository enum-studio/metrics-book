with

    source as (select * from {{ source("sample_ecommerce", "customers") }}),

    renamed as (
        select
            cast(customer_id as {{ dbt.type_string() }}) as customer_id,
            {{ utc_timestamp("created_at") }} as customer_created_timestamp,
            cast({{ utc_timestamp("created_at") }} as date) as customer_created_date,
            {{ utc_timestamp("updated_at") }} as customer_updated_timestamp,
            cast(email as {{ dbt.type_string() }}) as customer_email,
            upper(country_code) as customer_country_code,
            accepts_marketing as has_marketing_consent
        from source
    ),

    final as (select * from renamed)

select *
from final
