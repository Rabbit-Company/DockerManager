ALTER TABLE hosts ADD COLUMN disk_management integer NOT NULL DEFAULT 0;
CREATE TABLE md_arrays (
	host_id bigint NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	uuid text NOT NULL,
	name text NOT NULL,
	level text NOT NULL,
	filesystem text NOT NULL,
	mount_point text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (host_id, uuid)
);
