{%- set currency = amount_type() -%}
with
    order_lines as (
        select
            order_id,
            customer_id,
            order_created_date,
            net_sales_excl_vat_eur,
            refunds_excl_vat_eur,
            cost_of_goods_sold_excl_vat_eur
        from {{ ref("fct_ecommerce_high_level__order_line_profits") }}
        where is_sold_item
    ),

    /* Gross profit as the profit dataset counts it: net sales after refunds less
    the cost of the goods kept, where a line without a unit cost adds no cost. */
    order_gross_profits as (
        select
            order_id,
            customer_id,
            order_created_date,
            cast(
                sum(net_sales_excl_vat_eur - refunds_excl_vat_eur) as {{ currency }}
            ) as net_sales_excl_vat_eur,
            cast(
                sum(net_sales_excl_vat_eur - refunds_excl_vat_eur)
                - coalesce(sum(cost_of_goods_sold_excl_vat_eur), 0) as {{ currency }}
            ) as gross_profit_excl_vat_eur
        from order_lines
        group by 1, 2, 3
    ),

    final as (select * from order_gross_profits)

select *
from final
