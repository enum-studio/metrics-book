-- Every order line as its last load left it. A later run reads the rows loaded
-- since its own newest one, whatever day they belong to.
{{
    config(
        materialized="incremental",
        incremental_strategy="delete+insert",
        unique_key="order_line_id",
        on_schema_change="append_new_columns",
    )
}}
select
    order_line_id,
    order_date,
    customer_id,
    customer_email,
    city,
    net_sales_eur,
    cost_eur,
    loaded_timestamp
from {{ ref("stg_order_lines") }}
{% if is_incremental() and flags.WHICH != "compile" %}
where loaded_timestamp > (select max(loaded_timestamp) from {{ this }})
{% endif %}
