CREATE TABLE stack_schedules (
	stack_id integer PRIMARY KEY REFERENCES stacks (id) ON DELETE CASCADE,
	service text NOT NULL,
	schedule text NOT NULL,
	timeout_minutes integer NOT NULL DEFAULT 120,
	skip_on_deploy integer NOT NULL DEFAULT 1,
	enabled integer NOT NULL DEFAULT 1,
	next_run_at text
);
CREATE INDEX stack_schedules_due_idx ON stack_schedules (next_run_at) WHERE enabled = 1;
