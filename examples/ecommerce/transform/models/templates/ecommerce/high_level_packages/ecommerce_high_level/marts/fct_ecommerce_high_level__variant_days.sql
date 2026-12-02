{%- set currency = amount_type() -%}
with
    variant_days as (
        select * from {{ ref("int_ecommerce_high_level__create_variant_days") }}
    ),

    -- The grade model carries the variant's product and for-sale flag, so the
    -- variants mart is read through one path only.
    variants as (
        select variant_id, product_id, is_variant_for_sale, abc_grade
        from {{ ref("int_ecommerce_high_level__calculate_abc_grades") }}
    ),

    variant_days_with_variants as (
        select
            variant_days.variant_day_sk,
            variant_days.variant_id,
            variants.product_id,
            variant_days.warehouse_id,
            variant_days.calendar_date,
            variant_days.stock_counted_date,
            variants.is_variant_for_sale,
            variant_days.units_on_hand,
            variant_days.unit_cost_excl_vat_eur,
            cast(
                variant_days.units_on_hand
                * variant_days.unit_cost_excl_vat_eur as {{ currency }}
            ) as stock_value_at_cost_excl_vat_eur,
            -- The stock count mart's flag, carried with the count; a variant never
            -- counted is not out of stock.
            coalesce(variant_days.is_out_of_stock, false) as is_out_of_stock,
            variant_days.units_sold,
            variant_days.full_price_units_sold,
            variant_days.units_returned,
            variant_days.units_received
        from variant_days
        left join variants on variant_days.variant_id = variants.variant_id
    ),

    variant_days_with_recent_sales as (
        select
            *,
            -- The day itself and the 27 before it. A range over dates, so a missing
            -- day could not shift it; the interval has no dbt macro.
            cast(
                sum(units_sold) over (
                    partition by
                        {{- " variant_id, warehouse_id\n                    " ~ days_range("calendar_date", 27, 0, indent=24) }}
                ) as bigint
            ) as units_sold_in_last_28_days
        from variant_days_with_variants
    ),

    -- Dead stock is judged per product, over its variants and warehouses.
    product_days as (
        select
            variants.product_id,
            variant_days.calendar_date,
            cast(sum(variant_days.units_on_hand) as bigint) as units_on_hand,
            cast(
                sum(variant_days.units_sold + variant_days.units_received) as bigint
            ) as units_moved,
            min(variant_days.data_start_date) as data_start_date
        from variant_days
        inner join variants on variant_days.variant_id = variants.variant_id
        group by 1, 2
    ),

    -- The latest day up to this one on which a unit of the product was sold or
    -- received, in any warehouse.
    product_days_with_last_movements as (
        select
            *,
            max(case when units_moved > 0 then calendar_date end) over (
                partition by product_id order by calendar_date
            ) as last_movement_date
        from product_days
    ),

    -- Dead stock is stock with no unit sold or received in the 91 days up to and
    -- including the day. A day with less history than that cannot tell.
    dead_stock as (
        select
            product_id,
            calendar_date,
            case
                when units_on_hand > 0
                then
                    (
                        last_movement_date is null
                        or {{ dbt.datediff("last_movement_date", "calendar_date", "day") }}
                        >= 91
                    )
                    and {{ dbt.datediff("data_start_date", "calendar_date", "day") }}
                    >= 91
                else false
            end as is_dead_stock
        from product_days_with_last_movements
    ),

    -- Demand is read from the days the variant could sell, so a day out of stock
    -- adds neither its day nor its sales.
    variant_days_with_in_stock_sales as (
        select
            variant_id,
            warehouse_id,
            calendar_date,
            coalesce(is_out_of_stock, false) as is_out_of_stock,
            case
                when coalesce(is_out_of_stock, false) then 0 else 1
            end as in_stock_days,
            case
                when coalesce(is_out_of_stock, false) then 0 else units_sold
            end as in_stock_units_sold,
            case
                when coalesce(is_out_of_stock, false)
                then 0
                else net_sales_after_refunds_excl_vat_eur
            end as in_stock_net_sales_after_refunds_excl_vat_eur
        from variant_days
    ),

    /* A stock-out begins on a day out of stock after a day with stock, or on the
    variant's first day. Its demand is read from the in-stock days of the 28 days
    before it began, so the estimate holds still while it lasts. */
    variant_days_with_stock_out_starts as (
        select
            variant_id,
            warehouse_id,
            calendar_date,
            is_out_of_stock,
            is_out_of_stock
            and not coalesce(
                lag(is_out_of_stock) over (
                    partition by variant_id, warehouse_id order by calendar_date
                ),
                false
            ) as is_stock_out_start,
            sum(in_stock_days) over (
                partition by
                    {{- " variant_id, warehouse_id\n                " ~ days_range("calendar_date", 28, 1, indent=20) }}
            ) as in_stock_days_in_28_days_before,
            sum(in_stock_units_sold) over (
                partition by
                    {{- " variant_id, warehouse_id\n                " ~ days_range("calendar_date", 28, 1, indent=20) }}
            ) as in_stock_units_sold_in_28_days_before,
            sum(in_stock_net_sales_after_refunds_excl_vat_eur) over (
                partition by
                    {{- " variant_id, warehouse_id\n                " ~ days_range("calendar_date", 28, 1, indent=20) }}
            ) as in_stock_net_sales_in_28_days_before_excl_vat_eur
        from variant_days_with_in_stock_sales
    ),

    -- Numbers each stock-out, and prices its demand: average daily units over the
    -- in-stock days times average net price, nothing with no in-stock day or no
    -- unit sold.
    variant_days_with_stock_out_numbers as (
        select
            *,
            sum(case when is_stock_out_start then 1 else 0 end) over (
                partition by variant_id, warehouse_id
                order by calendar_date
                rows between unbounded preceding and current row
            ) as stock_out_number,
            coalesce(
                (
                    cast(in_stock_units_sold_in_28_days_before as {{ currency }})
                    / nullif(in_stock_days_in_28_days_before, 0)
                ) * (
                    in_stock_net_sales_in_28_days_before_excl_vat_eur
                    / nullif(in_stock_units_sold_in_28_days_before, 0)
                ),
                0
            ) as demand_in_28_days_before_excl_vat_eur
        from variant_days_with_stock_out_starts
    ),

    -- Every day of a stock-out loses the demand of the day it began.
    lost_sales as (
        select
            variant_id,
            warehouse_id,
            calendar_date,
            cast(
                case
                    when is_out_of_stock
                    then
                        max(
                            case
                                when is_stock_out_start
                                then demand_in_28_days_before_excl_vat_eur
                            end
                        ) over (partition by variant_id, warehouse_id, stock_out_number)
                    else 0
                end as {{ currency }}
            ) as estimated_lost_net_sales_excl_vat_eur
        from variant_days_with_stock_out_numbers
    ),

    variant_days_with_dead_stock_lost_sales_and_grades as (
        select
            variant_days_with_recent_sales.*,
            dead_stock.is_dead_stock,
            lost_sales.estimated_lost_net_sales_excl_vat_eur,
            variants.abc_grade
        from variant_days_with_recent_sales
        left join
            dead_stock
            on variant_days_with_recent_sales.product_id = dead_stock.product_id
            and variant_days_with_recent_sales.calendar_date = dead_stock.calendar_date
        left join
            lost_sales
            on variant_days_with_recent_sales.variant_id = lost_sales.variant_id
            and variant_days_with_recent_sales.warehouse_id = lost_sales.warehouse_id
            and variant_days_with_recent_sales.calendar_date = lost_sales.calendar_date
        left join
            variants on variant_days_with_recent_sales.variant_id = variants.variant_id
    ),

    final as (select * from variant_days_with_dead_stock_lost_sales_and_grades)

select *
from final {{ order_by_date("calendar_date") }}
