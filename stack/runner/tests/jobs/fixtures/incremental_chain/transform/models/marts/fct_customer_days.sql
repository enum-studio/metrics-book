-- One row for each customer and day. A later run builds again every day that
-- holds a line loaded since the mart's own newest one.
{{
    config(
        materialized="incremental",
        incremental_strategy="delete+insert",
        unique_key="order_date",
        on_schema_change="append_new_columns",
    )
}}
select
    order_date,
    customer_id,
    max(customer_email) as customer_email,
    max(city) as city,
    cast(count(*) as bigint) as number_of_lines,
    cast(sum(net_sales_eur) as decimal(18, 2)) as net_sales_eur,
    cast(sum(cost_eur) as decimal(18, 2)) as cost_eur,
    max(loaded_timestamp) as last_loaded_timestamp
from {{ ref("int_order_lines") }}
{% if is_incremental() and flags.WHICH != "compile" %}
where order_date in (
    select order_date
    from {{ ref("int_order_lines") }}
    where loaded_timestamp > (select max(last_loaded_timestamp) from {{ this }})
)
{% endif %}
group by order_date, customer_id
