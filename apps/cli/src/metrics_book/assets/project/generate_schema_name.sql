{#
    A project model's schema is the name of the layer folder it sits in: staging,
    intermediate or marts (docs/standards/sql.md, Packages). Every model of the
    project is named alike, the organisation's own and the ones copied in from a
    template, so no line of dbt_project.yml names a package or a template.

    The exception is a mart, a model in a marts/ folder: its schema is the
    warehouse's to decide (marts_schema_name), because publishing a run's marts
    works differently on each warehouse. Another package's models, such as
    dbt_project_evaluator's, and anything outside a layer folder keep dbt's naming.
#}
{% macro generate_schema_name(custom_schema_name, node) -%}
    {%- set layers = ["staging", "intermediate", "marts"] -%}
    {%- set ns = namespace(layer=none) -%}
    {%- if node.resource_type == "model" and node.package_name == project_name -%}
        {%- for folder in node.fqn[1:-1] -%}
            {%- if ns.layer is none and folder in layers -%}
                {%- set ns.layer = folder -%}
            {%- endif -%}
        {%- endfor -%}
    {%- endif -%}
    {%- if ns.layer == "marts" -%} {{ adapter.dispatch("marts_schema_name")(ns.layer) }}
    {%- elif ns.layer is not none -%} {{ ns.layer }}
    {%- elif custom_schema_name is none -%} {{ target.schema }}
    {%- else -%} {{ custom_schema_name | trim }}
    {%- endif -%}
{%- endmacro %}

{#
    duckdb builds every mart as a table of the lake's marts schema (the database
    marts_database_name gives it below). Publishing serves a snapshot of the
    lake, so the schema needs no run in its name.
#}
{% macro duckdb__marts_schema_name(layer) -%} {{ layer }} {%- endmacro %}

{#
    Elsewhere a run builds its marts as tables in a schema of its own,
    marts__<run>, where <run> is the first 12 hex characters of MB_RUN_ID.
    Publishing a run points the views of the served marts schema at it, so
    readers never see a run whose tests failed.
#}
{% macro default__marts_schema_name(layer) -%}
    {%- set run_id = env_var("MB_RUN_ID") -%}
    {%- set run_hex = run_id | replace("-", "") | lower -%}
    {%- if not modules.re.fullmatch("[0-9a-f]{12,}", run_hex) -%}
        {{
            exceptions.raise_compiler_error(
                "MB_RUN_ID must be a run's uuid, got '" ~ run_id ~ "'"
            )
        }}
    {%- endif -%}
    {{ layer }}__{{ run_hex[:12] }}
{%- endmacro %}

{#
    A project model's database is the target's, except a mart's, which is the
    warehouse's to decide (marts_database_name), as its schema is. On duckdb a
    mart is built in the DuckLake the profile attaches as lake; everything else
    stays in the build file. Elsewhere nothing changes.
#}
{% macro generate_database_name(custom_database_name=none, node=none) -%}
    {%- set layers = ["staging", "intermediate", "marts"] -%}
    {%- set ns = namespace(layer=none) -%}
    {%- if node is not none
        and node.resource_type == "model"
        and node.package_name == project_name -%}
        {%- for folder in node.fqn[1:-1] -%}
            {%- if ns.layer is none and folder in layers -%}
                {%- set ns.layer = folder -%}
            {%- endif -%}
        {%- endfor -%}
    {%- endif -%}
    {%- if ns.layer == "marts" -%} {{ adapter.dispatch("marts_database_name")() }}
    {%- elif custom_database_name is none -%} {{ target.database }}
    {%- else -%} {{ custom_database_name | trim }}
    {%- endif -%}
{%- endmacro %}

{% macro duckdb__marts_database_name() -%} lake {%- endmacro %}

{% macro default__marts_database_name() -%} {{ target.database }} {%- endmacro %}
