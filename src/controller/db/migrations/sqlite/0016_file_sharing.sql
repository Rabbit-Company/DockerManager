ALTER TABLE hosts ADD COLUMN file_sharing integer NOT NULL DEFAULT 0;
CREATE TABLE share_users (
	id integer PRIMARY KEY,
	host_id integer NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	name text NOT NULL,
	password_secret text NOT NULL,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	UNIQUE (host_id, name)
);
CREATE TABLE shares (
	id integer PRIMARY KEY,
	host_id integer NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	name text NOT NULL,
	path text NOT NULL,
	mount text NOT NULL,
	owner text NOT NULL,
	smb_users text,
	nfs_clients text,
	nfs_read_only integer NOT NULL DEFAULT 0,
	created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
	UNIQUE (host_id, name)
);
