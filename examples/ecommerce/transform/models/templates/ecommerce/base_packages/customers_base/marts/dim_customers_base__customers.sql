with

    customers as (select * from {{ ref("stg_customers_base__customers") }}),

    final as (
        select
            customer_id,
            customer_created_timestamp,
            customer_created_date,
            customer_email,
            customer_country_code,
            has_marketing_consent
        from customers
    )

select *
from final
