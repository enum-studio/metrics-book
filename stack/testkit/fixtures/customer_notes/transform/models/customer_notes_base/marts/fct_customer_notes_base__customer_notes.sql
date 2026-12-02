{{ config(enabled=staging_adapters is defined and "stg_customers_base__customers" in staging_adapters()) }}
select *
from {{ ref("stg_customer_notes_base__records_customer_notes") }}
