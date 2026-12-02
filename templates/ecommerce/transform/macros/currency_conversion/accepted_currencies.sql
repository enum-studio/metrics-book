{#
    The currencies the project converts between, upper case. A project sets its
    own list as the dbt var accepted_currencies in dbt_project.yml; the default is
    the sample data's. The rate source's base currency must be in it. Every
    conversion macro refuses a currency outside it when the model compiles.
#}
{% macro accepted_currencies() -%}
    {%- set currencies = var(
        "accepted_currencies", ["EUR", "DKK", "SEK", "NOK", "GBP", "USD"]
    ) -%}
    {%- do return(currencies | map("upper") | list) -%}
{%- endmacro %}
