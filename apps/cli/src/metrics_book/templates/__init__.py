"""Templates: complete, working slices of a setup that a project copies from.

`library` finds the templates and reads their template.yml, `install` copies one
into a project and checks a copy against its lock, `lock` is the project's
templates.lock.yml, `dbt_files` is the part of the project's own dbt project
that installing needs, `paths` decides which paths mb may touch, and `generated`
names what a build leaves in a template.
"""


class TemplateError(Exception):
    """Something a person can fix, said in one sentence, with what would fix it
    where the raiser knows."""

    def __init__(self, message: str, *, suggestion: str | None = None) -> None:
        super().__init__(message)
        self.suggestion = suggestion
