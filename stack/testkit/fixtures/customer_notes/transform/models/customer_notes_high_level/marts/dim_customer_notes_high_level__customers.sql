{{ config(enabled=staging_adapters is defined and "stg_customers_base__customers" in staging_adapters()) }}
with
    customers as (select customer_id from {{ ref("dim_customers_base__customers") }}),
    customer_notes as (
        select customer_id, count(*) as customer_note_count
        from {{ ref("fct_customer_notes_base__customer_notes") }}
        group by customer_id
    ),
    final as (
        select
            customers.customer_id,
            coalesce(customer_notes.customer_note_count, 0) as number_of_notes
        from customers
        left join customer_notes on customers.customer_id = customer_notes.customer_id
    )
select *
from final
