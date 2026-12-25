"""Which steps get Snowflake's login, readable without Snowflake's driver.

The worker asks before it starts, in an image that may not hold the driver. Importing
the driver also sets ARROW_DEFAULT_MEMORY_POOL in the environment, and the worker
refuses to start with a variable it does not know (lane_environment.enter_lane).
"""

from metrics_book_runner.warehouses import ChildEnvironment

OWNER_VARIABLE = "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"
DBT_KEY_NAME = "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY"
PLATFORM_DETECTION = "SNOWFLAKE_DISABLE_PLATFORM_DETECTION"


def child_environment(kind: str, declared: set[str]) -> ChildEnvironment:
    if kind == "dlt_pipeline":
        return ChildEnvironment(inherited=frozenset({OWNER_VARIABLE}))
    return ChildEnvironment(supplied=frozenset({DBT_KEY_NAME, PLATFORM_DETECTION}))
