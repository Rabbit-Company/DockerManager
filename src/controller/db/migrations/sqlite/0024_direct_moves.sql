-- A direct transfer between two hosts uses no backup destination. SQLite cannot drop NOT NULL in place, so the table is copied.
CREATE TABLE stack_moves_new (
	id integer PRIMARY KEY,
	source_stack_id integer NOT NULL REFERENCES stacks (id) ON DELETE CASCADE,
	target_host_id integer NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	destination_id integer REFERENCES backup_destinations (id),
	backup_id integer REFERENCES backups (id) ON DELETE SET NULL,
	target_stack_id integer REFERENCES stacks (id) ON DELETE SET NULL,
	status text NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'interrupted')),
	output text NOT NULL DEFAULT '',
	user_id integer REFERENCES users (id) ON DELETE SET NULL,
	started_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	finished_at text,
	keep_source integer NOT NULL DEFAULT 0
);
INSERT INTO stack_moves_new (id, source_stack_id, target_host_id, destination_id, backup_id, target_stack_id, status, output, user_id, started_at, finished_at, keep_source)
SELECT id, source_stack_id, target_host_id, destination_id, backup_id, target_stack_id, status, output, user_id, started_at, finished_at, keep_source FROM stack_moves;
DROP TABLE stack_moves;
ALTER TABLE stack_moves_new RENAME TO stack_moves;
CREATE INDEX stack_moves_source_idx ON stack_moves (source_stack_id, id DESC);
CREATE INDEX stack_moves_running_idx ON stack_moves (status) WHERE status = 'running';
