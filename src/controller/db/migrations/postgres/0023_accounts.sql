ALTER TABLE users ADD COLUMN all_hosts integer NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN disabled integer NOT NULL DEFAULT 0;

CREATE TABLE user_hosts (
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	host_id bigint NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	PRIMARY KEY (user_id, host_id)
);
CREATE INDEX user_hosts_host_idx ON user_hosts (host_id);

CREATE TABLE user_invites (
	token_hash text PRIMARY KEY,
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('invite', 'reset')),
	expires_at timestamptz NOT NULL,
	created_by bigint REFERENCES users (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_invites_user_idx ON user_invites (user_id);
