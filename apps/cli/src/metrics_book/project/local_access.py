import base64
import hashlib
import os
import pwd
import secrets
from urllib.parse import urlencode

import psycopg
from psycopg.types.json import Jsonb

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result
from metrics_book.project import ProjectError, load_project
from metrics_book.remote.access import proposed


def local_claim(
    email: str,
    provider: str,
    *,
    reason: str | None,
    dry_run: bool,
    if_needed: bool = False,
) -> Result:
    recovery = reason is not None
    if dry_run:
        return proposed(
            {
                "kind": "recover-admin" if recovery else "bootstrap",
                "email": email,
                "provider": provider,
                "reason": reason,
            }
        )
    if if_needed and (
        os.environ.get("NODE_ENV") not in {"development", "test"}
        or os.environ.get("ALLOW_DEV_SIGN_IN") != "1"
    ):
        raise refuse(
            codes.ACCESS_RECOVERY_LOCAL_ONLY,
            "Repeatable bootstrap requires both development sign-in locks.",
            field="dev_sign_in",
            suggestion="Use the local mb dev up launch environment.",
        )
    try:
        project = load_project()
    except ProjectError:
        raise refuse(
            codes.PROJECT_UNUSABLE,
            "Run locally in a Metrics Book project.",
            field="project",
            suggestion="Change to the deployment's project directory.",
            exit_code=2,
        ) from None
    connection = os.environ.get("MIGRATOR_DATABASE_URL")
    if not connection:
        raise refuse(
            codes.ACCESS_RECOVERY_LOCAL_ONLY,
            "Local access commands require the operator launch environment.",
            field="MIGRATOR_DATABASE_URL",
            suggestion=(
                "Have the VM operator run this command with the "
                "local migrator environment."
            ),
        )
    operator = f"{project.stack.name}:{pwd.getpwuid(os.getuid()).pw_name}:{os.getuid()}"
    try:
        with psycopg.connect(connection) as database:
            database.execute("select lock_access_state()")
            if if_needed:
                existing = database.execute(
                    """select state,expires_at::text from access_assignment
                       where access_fold(email)=access_fold(%s) and provider=%s
                       and roles @> array['admin'] and (state='active' or
                         (state='pending' and expires_at>clock_timestamp()))""",
                    (email, provider),
                ).fetchone()
                if existing is not None:
                    return Result(
                        details={
                            "applied": False,
                            "actor": operator,
                            "changes": [],
                            "diff": [],
                            "affected_count": 0,
                            "state": existing[0],
                            "expires_at": existing[1],
                        }
                    )
            state = database.execute(
                "select initialized from access_state where id"
            ).fetchone()
            if state is None:
                raise RuntimeError("Access state was not installed by the migrations")
            if state[0] != recovery:
                raise refuse(
                    codes.ACCESS_RECOVERY_LOCAL_ONLY,
                    (
                        "Bootstrap requires uninitialized state; "
                        "recovery requires initialized state."
                    ),
                    field="initialized",
                    value=str(state[0]).lower(),
                    suggestion=(
                        "Use recover-admin for initialized state or "
                        "bootstrap for a new deployment."
                    ),
                )
            snapshot = database.execute(
                """select coalesce(jsonb_object_agg(id,to_jsonb(a)), '{}'::jsonb)
                   from access_assignment a"""
            ).fetchone()
            assert snapshot is not None
            claim = database.execute(
                "select access_local_claim(%s,%s,%s,%s)",
                (email, provider, operator, reason if recovery else "bootstrap"),
            ).fetchone()
            assert claim is not None
            row = database.execute(
                """select id::text,revision::text,expires_at::text
                   from access_assignment where id=%s""",
                (claim[0],),
            ).fetchone()
            assert row is not None
            # A password admin has no provider to prove the address: the claim
            # comes with a one-time set-password link, printed here alone.
            token = (
                base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
                if provider == "password"
                else None
            )
            if token is not None:
                database.execute(
                    "select password_link_issue_local(%s,%s,%s)",
                    (email, operator, hashlib.sha256(token.encode()).digest()),
                )
            changed = database.execute(
                """select id::text,revision::text,state,to_jsonb(a)
                   from access_assignment a
                   where (%s::jsonb -> id::text) is distinct from to_jsonb(a)
                   order by id""",
                (Jsonb(snapshot[0]),),
            ).fetchall()
    except psycopg.Error as error:
        constraint = error.diag.constraint_name
        raise refuse(
            codes.ACCESS_LAST_ADMIN
            if constraint == "access_last_admin_check"
            else codes.ACCESS_RECOVERY_LOCAL_ONLY,
            "The local database refused the claim.",
            field=constraint or "database",
            suggestion=(
                "Check database readiness and initialization; "
                "restore valid state if no admin anchor remains."
            ),
        ) from None
    return Result(
        details={
            "applied": True,
            "actor": operator,
            "changes": [
                {
                    "kind": "access_assignment",
                    "id": item[0],
                    "revision": item[1],
                    "state": item[2],
                }
                for item in changed
            ],
            "diff": [
                {"before": snapshot[0].get(item[0]), "after": item[3]}
                for item in changed
            ],
            "affected_count": len(changed),
            "expires_at": row[2],
            "state": "pending",
            **({} if token is None else password_link(token)),
        }
    )


def password_link(token: str) -> dict[str, object]:
    """Where the first password admin sets a password, with the token once."""
    path = "/set-password?" + urlencode({"token": token})
    origin = os.environ.get("PUBLIC_BASE_URL", "").rstrip("/")
    return {
        "set_password_path": path,
        **({"set_password_link": origin + path} if origin else {}),
        "set_password_expires_in_hours": 24,
    }
