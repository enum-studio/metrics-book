{#
    Which staging models fill each staging contract. mb templates install and
    remove edit only the lines templates.lock.yml says they added. Add your own
    source's staging models here.
#}
{% macro staging_adapters() %}
    {% set fills = {
        "stg_conversion_rates_base__rates": ["stg_conversion_rates_base__sample_ecommerce_rates"],
        "stg_customers_base__customers": ["stg_customers_base__sample_ecommerce_customers"],
        "stg_inventory_base__inventory_snapshots": ["stg_inventory_base__sample_ecommerce_inventory_snapshots"],
        "stg_inventory_base__stock_receipts": ["stg_inventory_base__sample_ecommerce_stock_receipts"],
        "stg_marketing_base__ad_spend": ["stg_marketing_base__sample_ecommerce_ad_spend"],
        "stg_orders_base__fulfillments": ["stg_orders_base__sample_ecommerce_fulfillments"],
        "stg_orders_base__order_discount_codes": ["stg_orders_base__sample_ecommerce_orders_discount_codes"],
        "stg_orders_base__order_lines": ["stg_orders_base__sample_ecommerce_order_lines"],
        "stg_orders_base__orders": ["stg_orders_base__sample_ecommerce_orders"],
        "stg_orders_base__refund_lines": ["stg_orders_base__sample_ecommerce_refunds_refund_lines"],
        "stg_orders_base__refunds": ["stg_orders_base__sample_ecommerce_refunds"],
        "stg_orders_base__returns": ["stg_orders_base__sample_ecommerce_returns"],
        "stg_planning_base__budget": ["stg_planning_base__records_budget", "stg_planning_base__sample_ecommerce_budget"],
        "stg_products_base__products": ["stg_products_base__sample_ecommerce_products"],
        "stg_products_base__variants": ["stg_products_base__sample_ecommerce_variants"],
        "stg_service_base__complaints": ["stg_service_base__sample_ecommerce_complaints"],
        "stg_stores_base__store_visits": ["stg_stores_base__sample_ecommerce_store_visits"],
        "stg_web_analytics_base__web_sessions": ["stg_web_analytics_base__sample_ecommerce_web_sessions"],
    } %}
    {{ return(fills) }}
{% endmacro %}
