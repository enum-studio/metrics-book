{%- set currency = amount_type() -%}
with
    order_lines as (
        select
            order_line_id,
            order_id,
            customer_id,
            product_id,
            variant_id,
            order_created_date,
            shipping_country_code,
            customer_type,
            is_cancelled_order,
            is_gift_card,
            is_sold_item,
            quantity,
            unsent_quantity,
            returned_quantity,
            net_sales_excl_vat_eur,
            refunds_excl_vat_eur
        from {{ ref("fct_orders_base__order_lines") }}
    ),

    orders as (
        select order_id, is_first_order from {{ ref("fct_orders_base__orders") }}
    ),

    variants as (
        select variant_id, product_category
        from {{ ref("dim_products_base__variants") }}
    ),

    stock_snapshots as (
        select stock_snapshot_date, variant_id, unit_cost_excl_vat_eur
        from {{ ref("fct_inventory_base__stock_snapshots") }}
    ),

    -- A variant costs the same in both warehouses, so one row per variant and count.
    variant_unit_costs as (
        select
            variant_id,
            stock_snapshot_date,
            max(unit_cost_excl_vat_eur) as unit_cost_excl_vat_eur
        from stock_snapshots
        group by 1, 2
    ),

    ranked_variant_unit_costs as (
        select
            *,
            row_number() over (
                partition by variant_id order by stock_snapshot_date
            ) as count_rank
        from variant_unit_costs
    ),

    first_variant_unit_costs as (
        select variant_id, unit_cost_excl_vat_eur
        from ranked_variant_unit_costs
        where count_rank = 1
    ),

    -- Counts are taken every Monday, so an order takes the count of its week's
    -- Monday. An order placed before the first count takes the first count.
    order_lines_with_unit_costs as (
        select
            order_lines.order_line_id,
            order_lines.order_id,
            order_lines.customer_id,
            order_lines.product_id,
            order_lines.variant_id,
            order_lines.order_created_date,
            order_lines.shipping_country_code,
            order_lines.customer_type,
            orders.is_first_order,
            order_lines.is_cancelled_order,
            order_lines.is_gift_card,
            order_lines.is_sold_item,
            order_lines.quantity,
            order_lines.unsent_quantity,
            order_lines.returned_quantity,
            order_lines.net_sales_excl_vat_eur,
            order_lines.refunds_excl_vat_eur,
            variants.product_category,
            coalesce(
                variant_unit_costs.unit_cost_excl_vat_eur,
                first_variant_unit_costs.unit_cost_excl_vat_eur
            ) as unit_cost_excl_vat_eur
        from order_lines
        left join orders on order_lines.order_id = orders.order_id
        left join variants on order_lines.variant_id = variants.variant_id
        left join
            variant_unit_costs
            on order_lines.variant_id = variant_unit_costs.variant_id
            and cast(
                {{ dbt.date_trunc("week", "order_lines.order_created_date") }} as date
            )
            = variant_unit_costs.stock_snapshot_date
        left join
            first_variant_unit_costs
            on order_lines.variant_id = first_variant_unit_costs.variant_id
    ),

    order_line_unit_costs as (
        select
            order_line_id,
            order_id,
            customer_id,
            product_id,
            variant_id,
            order_created_date,
            shipping_country_code,
            customer_type,
            is_first_order,
            is_cancelled_order,
            is_sold_item,
            quantity,
            unsent_quantity,
            returned_quantity,
            net_sales_excl_vat_eur,
            refunds_excl_vat_eur,
            product_category,
            -- A gift card is paid for, not bought in.
            cast(
                case
                    when is_gift_card then 0 else unit_cost_excl_vat_eur
                end as {{ currency }}
            ) as unit_cost_excl_vat_eur
        from order_lines_with_unit_costs
    ),

    final as (select * from order_line_unit_costs)

select *
from final
