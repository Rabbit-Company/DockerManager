CREATE TABLE share_backup_plans (
	share_id integer PRIMARY KEY REFERENCES shares (id) ON DELETE CASCADE,
	destination_id integer NOT NULL REFERENCES backup_destinations (id),
	schedule text NOT NULL,
	keep_daily integer NOT NULL DEFAULT 7,
	keep_weekly integer NOT NULL DEFAULT 4,
	keep_monthly integer NOT NULL DEFAULT 6,
	include_recycle integer NOT NULL DEFAULT 0,
	enabled integer NOT NULL DEFAULT 1,
	next_run_at text
);
CREATE INDEX share_backup_plans_due_idx ON share_backup_plans (next_run_at) WHERE enabled = 1;

CREATE TABLE share_backups (
	id integer PRIMARY KEY,
	share_id integer NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
	destination_id integer NOT NULL REFERENCES backup_destinations (id),
	repo text NOT NULL,
	snapshot text,
	status text NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'interrupted')),
	trigger text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
	files integer NOT NULL DEFAULT 0,
	bytes integer NOT NULL DEFAULT 0,
	new_bytes integer NOT NULL DEFAULT 0,
	stored integer NOT NULL DEFAULT 0,
	changed integer NOT NULL DEFAULT 0,
	output text NOT NULL DEFAULT '',
	user_id integer REFERENCES users (id) ON DELETE SET NULL,
	started_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	finished_at text,
	deleted_at text
);
CREATE INDEX share_backups_share_idx ON share_backups (share_id, id DESC);
CREATE INDEX share_backups_running_idx ON share_backups (status) WHERE status = 'running';

CREATE TABLE share_backup_tasks (
	id integer PRIMARY KEY,
	backup_id integer REFERENCES share_backups (id) ON DELETE CASCADE,
	share_id integer NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('restore', 'verify', 'prune')),
	status text NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'interrupted')),
	detail text NOT NULL DEFAULT '',
	output text NOT NULL DEFAULT '',
	user_id integer REFERENCES users (id) ON DELETE SET NULL,
	started_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	finished_at text
);
CREATE INDEX share_backup_tasks_share_idx ON share_backup_tasks (share_id, id DESC);
CREATE INDEX share_backup_tasks_running_idx ON share_backup_tasks (status) WHERE status = 'running';
