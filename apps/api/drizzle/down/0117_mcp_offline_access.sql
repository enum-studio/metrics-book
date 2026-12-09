-- Reverses 0117 in effect only: offline_access stays allowed on the widened
-- clients, as Better Auth 1.7.12 allows it on every client it registers, and
-- a grant without it works as before. Nothing records which rows 0117
-- changed, so no row is narrowed.
SELECT 1;
