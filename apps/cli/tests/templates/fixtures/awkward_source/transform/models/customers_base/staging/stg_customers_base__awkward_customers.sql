select
    cast({{ adapter_id('awkward', "'customer_1'") }} as varchar) as customer_id,
    cast('2026-09-01 12:00:00' as timestamp) as customer_created_timestamp,
    cast('2026-09-01' as date) as customer_created_date,
    cast('2026-09-01 12:00:00' as timestamp) as customer_updated_timestamp,
    cast(null as varchar) as customer_country_code,
    cast(false as boolean) as has_marketing_consent
