{% snapshot e2e_event_history %}
{{ config(unique_key="event_id", strategy="check", check_cols=["amount"]) }}
select event_id, shop, amount from {{ ref("stg_e2e__events") }}
{% endsnapshot %}
