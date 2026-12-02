with

    ad_spend as (select * from {{ ref("stg_marketing_base__ad_spend") }}),

    final as (
        select
            ad_spend_sk,
            ad_spend_date,
            platform,
            campaign_id,
            campaign_name,
            campaign_type,
            utm_source,
            utm_medium,
            channel,
            is_paid_ads,
            impressions,
            clicks,
            marketing_spend_excl_vat_eur,
            platform_conversions,
            platform_conversion_value_excl_vat_eur
        from ad_spend
    )

select *
from final {{ order_by_date("ad_spend_date") }}
