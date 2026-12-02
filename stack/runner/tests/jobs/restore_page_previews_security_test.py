import pytest

from metrics_book_runner.restore import TABLES, RestoreError, selected_toc


def test_restore_inventory_accepts_page_preview_structure_only() -> None:
    inventory = b"".join(
        f"1; 0 1 TABLE public {table} migrator\n".encode()
        for table in sorted(TABLES | {"page_preview"})
    ) + (
        b"2; 0 1 TABLE drizzle __drizzle_migrations migrator\n"
        b"3; 0 1 CONSTRAINT public page_preview "
        b"page_preview_page_path_role_theme_pk migrator\n"
        b"4; 0 1 FK CONSTRAINT public page_preview "
        b"page_preview_run_id_run_id_fk migrator\n"
    )
    assert selected_toc(inventory) == inventory
    with pytest.raises(RestoreError, match="restore_toc_refused"):
        selected_toc(
            inventory
            + b"5; 0 1 CONSTRAINT public page_preview injected_check migrator\n"
        )
