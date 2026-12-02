{%- set currency = amount_type() -%}
with
    order_lines as (
        select
            variant_id, order_created_date, net_sales_excl_vat_eur, refunds_excl_vat_eur
        from {{ ref("fct_orders_base__order_lines") }}
        where is_sold_item
    ),

    variants as (
        select variant_id, product_id, is_variant_for_sale
        from {{ ref("dim_products_base__variants") }}
    ),

    dates as (
        select calendar_date
        from {{ ref("dim_ecommerce_high_level__dates") }}
        where is_within_order_history
    ),

    -- The last order day, not today, so a build on the same data grades the same.
    last_date as (select max(calendar_date) as data_end_date from dates),

    -- The day itself and the 364 before it.
    variant_net_sales_in_last_365_days as (
        select
            order_lines.variant_id,
            sum(
                order_lines.net_sales_excl_vat_eur - order_lines.refunds_excl_vat_eur
            ) as net_sales_excl_vat_eur
        from order_lines
        cross join last_date
        where
            {{ dbt.datediff("order_lines.order_created_date", "last_date.data_end_date", "day") }}
            between 0 and 364
        group by 1
    ),

    variants_with_net_sales as (
        select
            variants.variant_id,
            variants.product_id,
            variants.is_variant_for_sale,
            cast(
                coalesce(
                    variant_net_sales_in_last_365_days.net_sales_excl_vat_eur, 0
                ) as {{ currency }}
            ) as net_sales_excl_vat_eur
        from variants
        left join
            variant_net_sales_in_last_365_days
            on variants.variant_id = variant_net_sales_in_last_365_days.variant_id
    ),

    -- Ranked from the highest net sales; equal sales by variant_id, so the order
    -- and the grades never change between builds.
    variants_with_cumulative_shares as (
        select
            variant_id,
            product_id,
            is_variant_for_sale,
            net_sales_excl_vat_eur,
            cast(
                sum(net_sales_excl_vat_eur) over (
                    order by net_sales_excl_vat_eur desc, variant_id
                    rows between unbounded preceding and current row
                ) as {{ double_type() }}
            ) / nullif(
                cast(sum(net_sales_excl_vat_eur) over () as {{ double_type() }}), 0
            ) as cumulative_share_of_net_sales
        from variants_with_net_sales
    ),

    -- The variants making the top 80% of net sales are a, the next 15% b.
    abc_grades as (
        select
            variant_id,
            product_id,
            is_variant_for_sale,
            net_sales_excl_vat_eur,
            cumulative_share_of_net_sales,
            case
                when cumulative_share_of_net_sales <= 0.80
                then 'a'
                when cumulative_share_of_net_sales <= 0.95
                then 'b'
                else 'c'
            end as abc_grade
        from variants_with_cumulative_shares
    ),

    final as (select * from abc_grades)

select *
from final
