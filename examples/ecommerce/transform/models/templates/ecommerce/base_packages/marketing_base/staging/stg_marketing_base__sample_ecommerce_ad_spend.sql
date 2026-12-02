with

    source as (select * from {{ source("sample_ecommerce", "ad_spend") }}),

    renamed as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["date", "platform", "campaign_id"]
                )
            }} as ad_spend_sk,
            date as ad_spend_date,
            platform,
            cast(campaign_id as {{ dbt.type_string() }}) as campaign_id,
            campaign_name,
            campaign_type,
            utm_source,
            utm_medium,
            {{ channel_from_utm_medium("utm_medium") }} as channel,
            platform in ('google_ads', 'meta_ads', 'tiktok_ads') as is_paid_ads,
            impressions,
            clicks,
            spend as marketing_spend_excl_vat_eur,
            platform_conversions,
            platform_conversion_value as platform_conversion_value_excl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
