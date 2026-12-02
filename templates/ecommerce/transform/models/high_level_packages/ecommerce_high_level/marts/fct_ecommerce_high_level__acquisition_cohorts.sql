{%- set currency = amount_type() -%}
with
    customer_lifetimes as (
        select
            cast(
                {{ dbt.date_trunc("month", "customer_first_order_date") }} as date
            ) as cohort_month_start_date,
            net_sales_within_90_days_excl_vat_eur,
            net_sales_within_365_days_excl_vat_eur,
            gross_profit_within_90_days_excl_vat_eur,
            gross_profit_within_365_days_excl_vat_eur,
            has_finished_90_days,
            has_finished_365_days
        from {{ ref("fct_ecommerce_high_level__customer_lifetimes") }}
    ),

    ad_spend as (
        select ad_spend_date, marketing_spend_excl_vat_eur
        from {{ ref("fct_marketing_base__ad_spend") }}
    ),

    cohort_months as (
        select
            cohort_month_start_date,
            months_since_first_order,
            cumulative_gross_profit_per_customer_excl_vat_eur
        from {{ ref("fct_ecommerce_high_level__cohort_months") }}
    ),

    monthly_marketing_spend as (
        select
            cast(
                {{ dbt.date_trunc("month", "ad_spend_date") }} as date
            ) as month_start_date,
            sum(marketing_spend_excl_vat_eur) as marketing_spend_excl_vat_eur
        from ad_spend
        group by 1
    ),

    /* A value per customer is the average over the cohort's customers. A cohort
    has finished a window once its last customer has. */
    cohorts as (
        select
            cohort_month_start_date,
            count(*) as number_of_cohort_customers,
            cast(
                avg(net_sales_within_90_days_excl_vat_eur) as {{ currency }}
            ) as net_sales_within_90_days_per_customer_excl_vat_eur,
            cast(
                avg(net_sales_within_365_days_excl_vat_eur) as {{ currency }}
            ) as net_sales_within_365_days_per_customer_excl_vat_eur,
            cast(
                avg(gross_profit_within_90_days_excl_vat_eur) as {{ currency }}
            ) as gross_profit_within_90_days_per_customer_excl_vat_eur,
            cast(
                avg(gross_profit_within_365_days_excl_vat_eur) as {{ currency }}
            ) as gross_profit_within_365_days_per_customer_excl_vat_eur,
            {{ bool_and_of('has_finished_90_days') }} as has_finished_90_days,
            {{ bool_and_of('has_finished_365_days') }} as has_finished_365_days
        from customer_lifetimes
        group by 1
    ),

    /* Every month with spend or a new customer, so the cohorts' spend adds up to
    all marketing spend. A month without spend rows spent nothing; one without new
    customers has no acquisition cost. */
    cohorts_with_costs as (
        select
            coalesce(
                cohorts.cohort_month_start_date,
                monthly_marketing_spend.month_start_date
            ) as cohort_month_start_date,
            coalesce(
                cohorts.number_of_cohort_customers, 0
            ) as number_of_cohort_customers,
            cast(
                coalesce(
                    monthly_marketing_spend.marketing_spend_excl_vat_eur, 0
                ) as {{ currency }}
            ) as marketing_spend_excl_vat_eur,
            cast(
                coalesce(monthly_marketing_spend.marketing_spend_excl_vat_eur, 0)
                / cohorts.number_of_cohort_customers as {{ currency }}
            ) as customer_acquisition_cost_excl_vat_eur,
            cohorts.net_sales_within_90_days_per_customer_excl_vat_eur,
            cohorts.net_sales_within_365_days_per_customer_excl_vat_eur,
            cohorts.gross_profit_within_90_days_per_customer_excl_vat_eur,
            cohorts.gross_profit_within_365_days_per_customer_excl_vat_eur,
            cohorts.has_finished_90_days,
            cohorts.has_finished_365_days
        from cohorts
        full outer join
            monthly_marketing_spend
            on cohorts.cohort_month_start_date
            = monthly_marketing_spend.month_start_date
    ),

    paybacks as (
        select
            cohorts_with_costs.cohort_month_start_date,
            min(cohort_months.months_since_first_order) as months_to_payback
        from cohorts_with_costs
        inner join
            cohort_months
            on cohorts_with_costs.cohort_month_start_date
            = cohort_months.cohort_month_start_date
            and cohort_months.cumulative_gross_profit_per_customer_excl_vat_eur
            >= cohorts_with_costs.customer_acquisition_cost_excl_vat_eur
        group by 1
    ),

    acquisition_cohorts as (
        select cohorts_with_costs.*, paybacks.months_to_payback
        from cohorts_with_costs
        left join
            paybacks
            on cohorts_with_costs.cohort_month_start_date
            = paybacks.cohort_month_start_date
    ),

    final as (select * from acquisition_cohorts)

select *
from final {{ order_by_date("cohort_month_start_date") }}
