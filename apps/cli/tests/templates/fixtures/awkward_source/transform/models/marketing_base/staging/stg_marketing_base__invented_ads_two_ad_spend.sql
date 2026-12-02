select
    cast(
        {{ adapter_id('invented_ads_two', "'invented_two:spend_1'") }} as varchar
    ) as ad_spend_sk,
    cast('2026-10-01' as date) as ad_spend_date,
    cast('invented_two' as varchar) as platform,
    cast('campaign_2' as varchar) as campaign_id,
    cast('Invented campaign' as varchar) as campaign_name,
    cast('brand_awareness' as varchar) as campaign_type,
    cast('invented_two' as varchar) as utm_source,
    cast('CPC' as varchar) as utm_medium,
    cast({{ channel_from_utm_medium("'CPC'") }} as varchar) as channel,
    cast(true as boolean) as is_paid_ads,
    cast(100 as bigint) as impressions,
    cast(5 as bigint) as clicks,
    cast(56.78 as decimal(18, 4)) as marketing_spend_excl_vat_eur,
    cast(1 as bigint) as platform_conversions,
    cast(60 as decimal(18, 4)) as platform_conversion_value_excl_vat_eur
