with

    source as (select * from {{ source("sample_ecommerce", "store_visits") }}),

    renamed as (
        select
            {{ dbt_utils.generate_surrogate_key(["date", "location_id"]) }}
            as daily_store_visits_sk,
            date as store_visit_date,
            cast(location_id as {{ dbt.type_string() }}) as location_id,
            visits as store_visits
        from source
    ),

    final as (select * from renamed)

select *
from final
