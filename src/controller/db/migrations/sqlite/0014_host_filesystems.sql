CREATE TABLE host_filesystems (
	host_id integer NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	mount text NOT NULL,
	history integer NOT NULL DEFAULT 1,
	alerts integer NOT NULL DEFAULT 1,
	PRIMARY KEY (host_id, mount)
);
