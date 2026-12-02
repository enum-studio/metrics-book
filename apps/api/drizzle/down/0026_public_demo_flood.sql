DROP FUNCTION prune_anonymous_history();
ALTER TABLE query_result RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_scale_factor, autovacuum_vacuum_cost_delay, toast.autovacuum_vacuum_threshold, toast.autovacuum_vacuum_scale_factor, toast.autovacuum_vacuum_cost_delay);
ALTER TABLE query_result_row RESET (autovacuum_vacuum_threshold, autovacuum_vacuum_scale_factor, autovacuum_vacuum_cost_delay, toast.autovacuum_vacuum_threshold, toast.autovacuum_vacuum_scale_factor, toast.autovacuum_vacuum_cost_delay);
ALTER TABLE query_result DROP CONSTRAINT query_result_retention_check;
UPDATE query_result SET expires_at = created_at + interval '24 hours' WHERE principal_kind = 'anonymous';
ALTER TABLE query_result ADD CONSTRAINT query_result_retention_check CHECK (expires_at = created_at + interval '24 hours');
