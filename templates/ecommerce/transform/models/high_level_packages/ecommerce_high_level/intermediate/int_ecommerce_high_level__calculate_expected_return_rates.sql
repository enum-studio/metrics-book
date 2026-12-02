with
    order_lines as (
        select
            variant_id,
            shipping_country_code,
            order_created_date,
            quantity,
            returned_quantity,
            net_sales_excl_vat_eur
        from {{ ref("fct_orders_base__order_lines") }}
        where is_sold_item
    ),

    variants as (
        select variant_id, product_category
        from {{ ref("dim_products_base__variants") }}
    ),

    sold_items_by_month as (
        select
            variants.product_category,
            order_lines.shipping_country_code,
            cast(
                {{ dbt.date_trunc("month", "order_lines.order_created_date") }} as date
            ) as month_start_date,
            sum(order_lines.net_sales_excl_vat_eur) as net_sales_excl_vat_eur,
            -- The share of each line's net sales that came back with its units.
            sum(
                order_lines.net_sales_excl_vat_eur
                * order_lines.returned_quantity
                / order_lines.quantity
            ) as returned_net_sales_excl_vat_eur
        from order_lines
        inner join variants on order_lines.variant_id = variants.variant_id
        group by 1, 2, 3
    ),

    months as (
        {{
            date_spine_without_queries(
                "month",
                "(select min(sold_items_by_month.month_start_date) from sold_items_by_month)",
                "(select max(sold_items_by_month.month_start_date) from sold_items_by_month)",
            )
        }}
    ),

    categories_and_countries as (
        select distinct product_category, shipping_country_code from sold_items_by_month
    ),

    -- A row for every month, so a month without sales still has its past.
    monthly_sales as (
        select
            categories_and_countries.product_category,
            categories_and_countries.shipping_country_code,
            months.date_month as month_start_date,
            row_number() over (
                partition by
                    categories_and_countries.product_category,
                    categories_and_countries.shipping_country_code
                order by months.date_month
            ) as month_number,
            coalesce(sold_items_by_month.net_sales_excl_vat_eur, 0) as net_sales,
            coalesce(
                sold_items_by_month.returned_net_sales_excl_vat_eur, 0
            ) as returned_net_sales
        from categories_and_countries
        cross join months
        left join
            sold_items_by_month
            on categories_and_countries.product_category
            = sold_items_by_month.product_category
            and categories_and_countries.shipping_country_code
            = sold_items_by_month.shipping_country_code
            and months.date_month = sold_items_by_month.month_start_date
    ),

    -- Returns come in late, so a month looks at the 12 months that ended two
    -- months before it. The history's first year is the past of its first two months.
    monthly_sales_with_pasts as (
        select
            *,
            sum(net_sales) over (
                partition by product_category, shipping_country_code
                order by month_start_date
                rows between 13 preceding and 2 preceding
            ) as past_net_sales,
            sum(returned_net_sales) over (
                partition by product_category, shipping_country_code
                order by month_start_date
                rows between 13 preceding and 2 preceding
            ) as past_returned_net_sales,
            sum(case when month_number <= 12 then net_sales end) over (
                partition by product_category, shipping_country_code
            ) as first_year_net_sales,
            sum(case when month_number <= 12 then returned_net_sales end) over (
                partition by product_category, shipping_country_code
            ) as first_year_returned_net_sales
        from monthly_sales
    ),

    expected_return_rates as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["product_category", "shipping_country_code", "month_start_date"]
                )
            }} as expected_return_rate_sk,
            product_category,
            shipping_country_code,
            month_start_date,
            cast(
                case
                    when month_number <= 2
                    then first_year_returned_net_sales / nullif(first_year_net_sales, 0)
                    else past_returned_net_sales / nullif(past_net_sales, 0)
                end as {{ double_type() }}
            ) as expected_return_rate
        from monthly_sales_with_pasts
    ),

    final as (select * from expected_return_rates)

select *
from final
