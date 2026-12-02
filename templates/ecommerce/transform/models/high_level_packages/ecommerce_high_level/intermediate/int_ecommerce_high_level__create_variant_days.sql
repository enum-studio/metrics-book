{%- set currency = amount_type() -%}
with
    daily_movements as (
        select *
        from {{ ref("int_ecommerce_high_level__calculate_daily_variant_movements") }}
    ),

    stock_snapshots as (
        select
            stock_snapshot_date,
            variant_id,
            warehouse_id,
            units_on_hand,
            unit_cost_excl_vat_eur,
            is_out_of_stock
        from {{ ref("fct_inventory_base__stock_snapshots") }}
    ),

    dates as (
        select calendar_date
        from {{ ref("dim_ecommerce_high_level__dates") }}
        where is_within_order_history
    ),

    -- Carried on every day, so the variant day mart can tell a day with too short a
    -- history for dead stock without reading the dates mart a second time.
    first_date as (select min(calendar_date) as data_start_date from dates),

    -- Before the first count of all, stock is unknown, and the few pairs that sold
    -- then would give an opening stock far too small. The grid starts at the count.
    first_stock_snapshot as (
        select min(stock_snapshot_date) as first_count_date from stock_snapshots
    ),

    movements_since_first_stock_snapshot as (
        select
            daily_movements.variant_id,
            daily_movements.warehouse_id,
            daily_movements.calendar_date
        from daily_movements
        cross join first_stock_snapshot
        where daily_movements.calendar_date >= first_stock_snapshot.first_count_date
    ),

    movement_and_count_days as (
        select variant_id, warehouse_id, calendar_date
        from movements_since_first_stock_snapshot
        union all
        select variant_id, warehouse_id, stock_snapshot_date as calendar_date
        from stock_snapshots
    ),

    -- The day a variant first sold, came in or was counted in a warehouse, from the
    -- first count of all on.
    first_variant_warehouse_days as (
        select variant_id, warehouse_id, min(calendar_date) as first_day
        from movement_and_count_days
        group by 1, 2
    ),

    first_stock_snapshots as (
        select variant_id, warehouse_id, min(stock_snapshot_date) as first_count_date
        from stock_snapshots
        group by 1, 2
    ),

    -- One row for every day from then on, so no sold unit drops out.
    variant_warehouse_days as (
        select
            first_variant_warehouse_days.variant_id,
            first_variant_warehouse_days.warehouse_id,
            dates.calendar_date
        from first_variant_warehouse_days
        inner join
            dates on first_variant_warehouse_days.first_day <= dates.calendar_date
    ),

    -- Counts are taken every Monday, so most days find theirs through their week.
    variant_warehouse_days_with_week_counts as (
        select
            variant_warehouse_days.variant_id,
            variant_warehouse_days.warehouse_id,
            variant_warehouse_days.calendar_date,
            stock_snapshots.stock_snapshot_date
        from variant_warehouse_days
        left join
            stock_snapshots
            on variant_warehouse_days.variant_id = stock_snapshots.variant_id
            and variant_warehouse_days.warehouse_id = stock_snapshots.warehouse_id
            and cast(
                {{ dbt.date_trunc("week", "variant_warehouse_days.calendar_date") }}
                as date
            )
            = stock_snapshots.stock_snapshot_date
    ),

    -- A day takes the latest count on or before it, also when a Monday's count is
    -- missing, and a day before the first count takes the first.
    variant_warehouse_days_with_counted_dates as (
        select
            variant_warehouse_days_with_week_counts.variant_id,
            variant_warehouse_days_with_week_counts.warehouse_id,
            variant_warehouse_days_with_week_counts.calendar_date,
            coalesce(
                max(variant_warehouse_days_with_week_counts.stock_snapshot_date) over (
                    partition by
                        variant_warehouse_days_with_week_counts.variant_id,
                        variant_warehouse_days_with_week_counts.warehouse_id
                    order by variant_warehouse_days_with_week_counts.calendar_date
                ),
                first_stock_snapshots.first_count_date
            ) as stock_counted_date
        from variant_warehouse_days_with_week_counts
        left join
            first_stock_snapshots
            on variant_warehouse_days_with_week_counts.variant_id
            = first_stock_snapshots.variant_id
            and variant_warehouse_days_with_week_counts.warehouse_id
            = first_stock_snapshots.warehouse_id
    ),

    variant_days as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["variant_id", "warehouse_id", "calendar_date"]
                )
            }} as variant_day_sk,
            variant_id,
            warehouse_id,
            calendar_date,
            stock_counted_date
        from variant_warehouse_days_with_counted_dates
    ),

    variant_days_with_stock_and_movements as (
        select
            variant_days.variant_day_sk,
            variant_days.variant_id,
            variant_days.warehouse_id,
            variant_days.calendar_date,
            variant_days.stock_counted_date,
            stock_snapshots.units_on_hand,
            stock_snapshots.unit_cost_excl_vat_eur,
            stock_snapshots.is_out_of_stock,
            coalesce(daily_movements.units_sold, 0) as units_sold,
            coalesce(daily_movements.full_price_units_sold, 0) as full_price_units_sold,
            coalesce(daily_movements.units_returned, 0) as units_returned,
            cast(
                coalesce(
                    daily_movements.net_sales_after_refunds_excl_vat_eur, 0
                ) as {{ currency }}
            ) as net_sales_after_refunds_excl_vat_eur,
            coalesce(daily_movements.units_received, 0) as units_received,
            first_date.data_start_date
        from variant_days
        cross join first_date
        left join
            stock_snapshots
            on variant_days.variant_id = stock_snapshots.variant_id
            and variant_days.warehouse_id = stock_snapshots.warehouse_id
            and variant_days.stock_counted_date = stock_snapshots.stock_snapshot_date
        left join
            daily_movements
            on variant_days.variant_id = daily_movements.variant_id
            and variant_days.warehouse_id = daily_movements.warehouse_id
            and variant_days.calendar_date = daily_movements.calendar_date
    ),

    final as (select * from variant_days_with_stock_and_movements)

select *
from final
