CREATE TABLE ups_samples (
	device_id integer NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	ts integer NOT NULL,
	charge real,
	runtime real,
	load real,
	on_battery integer NOT NULL DEFAULT 0,
	PRIMARY KEY (device_id, ts)
);
CREATE TABLE ups_samples_1h (
	device_id integer NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	ts integer NOT NULL,
	charge real,
	runtime real,
	load real,
	on_battery integer NOT NULL DEFAULT 0,
	PRIMARY KEY (device_id, ts)
);
CREATE TABLE ups_outages (
	id integer PRIMARY KEY,
	device_id integer NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	started_ms integer NOT NULL,
	last_ms integer NOT NULL,
	ended_ms integer,
	min_charge real,
	min_runtime real,
	shutdowns text NOT NULL DEFAULT '[]'
);
CREATE INDEX ups_outages_device ON ups_outages (device_id, started_ms);
