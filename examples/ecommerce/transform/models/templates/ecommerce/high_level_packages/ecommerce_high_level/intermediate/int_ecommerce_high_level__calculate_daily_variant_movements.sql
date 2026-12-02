{%- set currency = amount_type() -%}
with
    order_lines as (
        select
            variant_id,
            sales_channel,
            order_created_date,
            is_full_price_item,
            quantity,
            returned_quantity,
            net_sales_excl_vat_eur,
            refunds_excl_vat_eur
        from {{ ref("fct_orders_base__order_lines") }}
        where is_sold_item and variant_id is not null
    ),

    stock_receipts as (
        select variant_id, warehouse_id, stock_received_date, received_units
        from {{ ref("fct_inventory_base__stock_receipts") }}
    ),

    -- Store orders sell from the stores' stock, every other order from the online
    -- warehouse.
    daily_order_movements as (
        select
            variant_id,
            case
                when sales_channel = 'store' then 'wh_stores' else 'wh_cph'
            end as warehouse_id,
            order_created_date as calendar_date,
            cast(sum(quantity) as bigint) as units_sold,
            cast(
                sum(case when is_full_price_item then quantity else 0 end) as bigint
            ) as full_price_units_sold,
            cast(sum(returned_quantity) as bigint) as units_returned,
            -- After refunds, on the order's day, as the template's net sales are.
            cast(
                sum(net_sales_excl_vat_eur - refunds_excl_vat_eur) as {{ currency }}
            ) as net_sales_after_refunds_excl_vat_eur
        from order_lines
        group by 1, 2, 3
    ),

    daily_receipt_movements as (
        select
            variant_id,
            warehouse_id,
            stock_received_date as calendar_date,
            cast(sum(received_units) as bigint) as units_received
        from stock_receipts
        group by 1, 2, 3
    ),

    daily_movements as (
        select
            coalesce(
                daily_order_movements.variant_id, daily_receipt_movements.variant_id
            ) as variant_id,
            coalesce(
                daily_order_movements.warehouse_id, daily_receipt_movements.warehouse_id
            ) as warehouse_id,
            coalesce(
                daily_order_movements.calendar_date,
                daily_receipt_movements.calendar_date
            ) as calendar_date,
            coalesce(daily_order_movements.units_sold, 0) as units_sold,
            coalesce(
                daily_order_movements.full_price_units_sold, 0
            ) as full_price_units_sold,
            coalesce(daily_order_movements.units_returned, 0) as units_returned,
            -- Postgres drops the scale of a decimal coalesced with an integer.
            cast(
                coalesce(
                    daily_order_movements.net_sales_after_refunds_excl_vat_eur, 0
                ) as {{ currency }}
            ) as net_sales_after_refunds_excl_vat_eur,
            coalesce(daily_receipt_movements.units_received, 0) as units_received
        from daily_order_movements
        full outer join
            daily_receipt_movements
            on daily_order_movements.variant_id = daily_receipt_movements.variant_id
            and daily_order_movements.warehouse_id
            = daily_receipt_movements.warehouse_id
            and daily_order_movements.calendar_date
            = daily_receipt_movements.calendar_date
    ),

    daily_movements_with_keys as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["variant_id", "warehouse_id", "calendar_date"]
                )
            }} as variant_day_sk, *
        from daily_movements
    ),

    final as (select * from daily_movements_with_keys)

select *
from final
