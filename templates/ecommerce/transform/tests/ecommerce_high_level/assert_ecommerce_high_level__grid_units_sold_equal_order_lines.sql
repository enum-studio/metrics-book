{{ config(tags=["template:ecommerce"]) }}

-- No sold unit may drop out of the daily stock grid, so its total sold units are
-- the quantity of the sold items on the order lines placed on or after the grid's
-- first day, the first stock count. The first count comes from the stock counts,
-- not from the grid, so a grid that started late would show here.
with
    variant_days as (
        select coalesce(sum(units_sold), 0) as units_sold
        from {{ ref("fct_ecommerce_high_level__variant_days") }}
    ),

    first_stock_snapshot as (
        select min(stock_snapshot_date) as first_count_date
        from {{ ref("fct_inventory_base__stock_snapshots") }}
    ),

    order_lines as (
        select coalesce(sum(fct_orders_base__order_lines.quantity), 0) as units_sold
        from {{ ref("fct_orders_base__order_lines") }}
        cross join first_stock_snapshot
        where
            fct_orders_base__order_lines.is_sold_item
            and fct_orders_base__order_lines.variant_id is not null
            and fct_orders_base__order_lines.order_created_date
            >= first_stock_snapshot.first_count_date
    ),

    differences as (
        select
            variant_days.units_sold as variant_day_units_sold,
            order_lines.units_sold as order_line_units_sold
        from variant_days
        cross join order_lines
        where variant_days.units_sold != order_lines.units_sold
    )

select *
from differences
