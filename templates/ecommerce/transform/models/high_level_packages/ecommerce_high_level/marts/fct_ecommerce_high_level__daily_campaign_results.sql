{%- set currency = amount_type() -%}
with
    ad_spend as (select * from {{ ref("fct_marketing_base__ad_spend") }}),

    orders as (
        select order_id, order_created_date, landing_utm_campaign
        from {{ ref("fct_orders_base__orders") }}
        -- An order only counts for a campaign once it went ahead.
        where not is_cancelled_order and landing_utm_campaign is not null
    ),

    order_line_profits as (
        select
            order_id,
            net_sales_excl_vat_eur,
            refunds_excl_vat_eur,
            expected_returns_excl_vat_eur,
            expected_cost_of_goods_kept_excl_vat_eur
        from {{ ref("fct_ecommerce_high_level__order_line_profits") }}
        where is_sold_item
    ),

    order_costs as (
        select order_id, order_cost_excl_vat_eur
        from {{ ref("fct_orders_base__order_costs") }}
        where not is_cancelled_order
    ),

    profits_by_order as (
        select
            order_id,
            sum(
                net_sales_excl_vat_eur - refunds_excl_vat_eur
            ) as net_sales_excl_vat_eur,
            sum(expected_returns_excl_vat_eur) as expected_returns_excl_vat_eur,
            sum(
                expected_cost_of_goods_kept_excl_vat_eur
            ) as expected_cost_of_goods_kept_excl_vat_eur
        from order_line_profits
        group by 1
    ),

    costs_by_order as (
        select order_id, sum(order_cost_excl_vat_eur) as order_costs_excl_vat_eur
        from order_costs
        group by 1
    ),

    campaign_orders as (
        select
            orders.landing_utm_campaign as campaign_id,
            orders.order_created_date as ad_spend_date,
            orders.order_id,
            coalesce(
                profits_by_order.net_sales_excl_vat_eur, 0
            ) as net_sales_excl_vat_eur,
            coalesce(profits_by_order.net_sales_excl_vat_eur, 0)
            - coalesce(profits_by_order.expected_returns_excl_vat_eur, 0)
            - coalesce(profits_by_order.expected_cost_of_goods_kept_excl_vat_eur, 0)
            - coalesce(
                costs_by_order.order_costs_excl_vat_eur, 0
            ) as contribution_before_marketing_excl_vat_eur
        from orders
        left join profits_by_order on orders.order_id = profits_by_order.order_id
        left join costs_by_order on orders.order_id = costs_by_order.order_id
    ),

    attributed_by_campaign_day as (
        select
            campaign_id,
            ad_spend_date,
            count(order_id) as attributed_orders,
            sum(net_sales_excl_vat_eur) as attributed_net_sales_excl_vat_eur,
            sum(
                contribution_before_marketing_excl_vat_eur
            ) as attributed_contribution_before_marketing_excl_vat_eur
        from campaign_orders
        group by 1, 2
    ),

    -- Orders that name a campaign with no spend that day have no row here.
    daily_campaign_results as (
        select
            ad_spend.ad_spend_sk,
            ad_spend.ad_spend_date,
            ad_spend.platform,
            ad_spend.campaign_id,
            ad_spend.campaign_name,
            ad_spend.campaign_type,
            ad_spend.channel,
            ad_spend.is_paid_ads,
            ad_spend.impressions,
            ad_spend.clicks,
            ad_spend.marketing_spend_excl_vat_eur,
            ad_spend.platform_conversions,
            ad_spend.platform_conversion_value_excl_vat_eur,
            coalesce(
                attributed_by_campaign_day.attributed_orders, 0
            ) as attributed_orders,
            cast(
                coalesce(
                    attributed_by_campaign_day.attributed_net_sales_excl_vat_eur, 0
                ) as {{ currency }}
            ) as attributed_net_sales_excl_vat_eur,
            cast(
                coalesce(
                    attributed_by_campaign_day.attributed_contribution_before_marketing_excl_vat_eur,
                    0
                ) as {{ currency }}
            ) as attributed_contribution_before_marketing_excl_vat_eur
        from ad_spend
        left join
            attributed_by_campaign_day
            on ad_spend.campaign_id = attributed_by_campaign_day.campaign_id
            and ad_spend.ad_spend_date = attributed_by_campaign_day.ad_spend_date
    ),

    final as (select * from daily_campaign_results)

select *
from final {{ order_by_date("ad_spend_date") }}
