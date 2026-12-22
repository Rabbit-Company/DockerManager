ALTER TABLE shares ADD COLUMN time_machine integer NOT NULL DEFAULT 0;
ALTER TABLE shares ADD COLUMN time_machine_max_gb integer;
ALTER TABLE shares ADD COLUMN recycle_days integer;
ALTER TABLE hosts ADD COLUMN smart_tests integer NOT NULL DEFAULT 0;
ALTER TABLE hosts ADD COLUMN spindown_minutes integer NOT NULL DEFAULT 0;
CREATE TABLE smart_test_runs (
	host_id bigint NOT NULL REFERENCES hosts (id) ON DELETE CASCADE,
	drive text NOT NULL,
	kind text NOT NULL,
	started_ms bigint NOT NULL,
	PRIMARY KEY (host_id, drive, kind)
);
CREATE TABLE ups_devices (
	id bigserial PRIMARY KEY,
	name text NOT NULL UNIQUE,
	address text NOT NULL,
	port integer NOT NULL DEFAULT 3493,
	ups_name text NOT NULL,
	username text,
	password_secret text,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE host_power (
	host_id bigint PRIMARY KEY REFERENCES hosts (id) ON DELETE CASCADE,
	device_id bigint NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	charge_percent integer NOT NULL,
	runtime_minutes integer NOT NULL,
	battery_minutes integer NOT NULL
);
