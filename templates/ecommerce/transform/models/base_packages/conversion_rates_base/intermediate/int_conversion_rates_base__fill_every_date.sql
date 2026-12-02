{#
    Rates run this many days past the last one published, so an amount dated
    after the newest rate, such as an order placed before today's rate is out,
    still converts. Past it, a conversion has no rate and its test fails, which
    is how a rate feed that stopped shows up.
#}
{%- set days_ahead = var("conversion_rates_days_ahead", 180) -%}

with

    exchange_rates as (
        select *
        from {{ ref("stg_conversion_rates_base__rates") }}
        where
            currency_code in (
                {%- for currency in accepted_currencies() %}
                    '{{ currency }}'{%- if not loop.last %},{% endif %}
                {%- endfor %}
            )
            and currency_code != base_currency_code
    ),

    published_until as (
        select
            exchange_rate_published_date,
            base_currency_code,
            currency_code,
            exchange_rate,
            lead(exchange_rate_published_date) over (
                partition by currency_code order by exchange_rate_published_date
            ) as next_exchange_rate_published_date
        from exchange_rates
    ),

    days as (
        {{
            date_spine_without_queries(
                "day",
                "(select min(exchange_rates.exchange_rate_published_date) from exchange_rates)",
                "(select "
                ~ dbt.dateadd(
                    "day", days_ahead, "max(exchange_rates.exchange_rate_published_date)"
                )
                ~ " from exchange_rates)",
            )
        }}
    ),

    carried_forward as (
        select
            days.date_day as exchange_rate_date,
            published_until.base_currency_code,
            published_until.currency_code,
            published_until.exchange_rate,
            published_until.exchange_rate_published_date
        from days
        inner join
            published_until
            on days.date_day >= published_until.exchange_rate_published_date
            and (
                days.date_day < published_until.next_exchange_rate_published_date
                or published_until.next_exchange_rate_published_date is null
            )
    ),

    base_currencies as (select distinct base_currency_code from exchange_rates),

    base_currency_at_par as (
        select
            days.date_day as exchange_rate_date,
            base_currencies.base_currency_code,
            base_currencies.base_currency_code as currency_code,
            cast(1 as {{ exchange_rate_type() }}) as exchange_rate,
            days.date_day as exchange_rate_published_date
        from days
        cross join base_currencies
    ),

    every_date as (
        select *
        from carried_forward
        union all
        select *
        from base_currency_at_par
    ),

    final as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["exchange_rate_date", "currency_code"]
                )
            }} as exchange_rate_sk,
            exchange_rate_date,
            base_currency_code,
            currency_code,
            exchange_rate,
            exchange_rate_published_date,
            exchange_rate_date
            != exchange_rate_published_date as is_carried_forward_exchange_rate
        from every_date
    )

select *
from final
