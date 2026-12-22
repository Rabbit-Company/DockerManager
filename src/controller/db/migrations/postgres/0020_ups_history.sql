CREATE TABLE ups_samples (
	device_id bigint NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	ts bigint NOT NULL,
	charge double precision,
	runtime double precision,
	load double precision,
	on_battery integer NOT NULL DEFAULT 0,
	PRIMARY KEY (device_id, ts)
);
CREATE TABLE ups_samples_1h (
	device_id bigint NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	ts bigint NOT NULL,
	charge double precision,
	runtime double precision,
	load double precision,
	on_battery integer NOT NULL DEFAULT 0,
	PRIMARY KEY (device_id, ts)
);
CREATE TABLE ups_outages (
	id bigserial PRIMARY KEY,
	device_id bigint NOT NULL REFERENCES ups_devices (id) ON DELETE CASCADE,
	started_ms bigint NOT NULL,
	last_ms bigint NOT NULL,
	ended_ms bigint,
	min_charge double precision,
	min_runtime double precision,
	shutdowns text NOT NULL DEFAULT '[]'
);
CREATE INDEX ups_outages_device ON ups_outages (device_id, started_ms);
