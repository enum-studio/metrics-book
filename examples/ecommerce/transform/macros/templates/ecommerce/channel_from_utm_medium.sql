{#
    The marketing channel a visit or a campaign belongs to, from the utm_medium
    its links carry (docs/design/sample_data.md, web_sessions). The values are
    the channels web analytics reports sessions by, so orders, ad spend and
    sessions break down the same way. A visit with no medium came direct.
    Mediums are compared without case. A medium not listed here belongs to 'other'.

    is_tracked_visit, when given, is a boolean expression that is false for a
    row with no visit to the web shop behind it, such as a store or
    marketplace order: that row's channel is 'no_tracked_visit', so it shows
    as a value of its own and not as an empty channel.
#}
{% macro channel_from_utm_medium(utm_medium, is_tracked_visit=none) -%}
    case
        {%- if is_tracked_visit is not none %}
            when not {{ is_tracked_visit }} then 'no_tracked_visit'
        {%- endif %}
        when {{ utm_medium }} is null
        then 'direct'
        when lower({{ utm_medium }}) = 'cpc'
        then 'paid_search'
        when lower({{ utm_medium }}) = 'paid_social'
        then 'paid_social'
        when lower({{ utm_medium }}) = 'email'
        then 'email'
        when lower({{ utm_medium }}) = 'affiliate'
        then 'affiliate'
        when lower({{ utm_medium }}) = 'organic'
        then 'organic_search'
        when lower({{ utm_medium }}) = 'referral'
        then 'referral'
        else 'other'
    end
{%- endmacro %}
