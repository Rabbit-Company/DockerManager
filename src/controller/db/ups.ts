import type { NutSource } from "../../shared/nut.ts";
import type { PowerConfig, UpsPolicy } from "../../shared/ups.ts";
import { decrypt, encrypt } from "../lib/secrets.ts";
import { sql, withWriteLock } from "./index.ts";

/** A UPS that a NUT server serves, such as a UniFi UPS on the network. */
export interface UpsDevice {
	id: number;
	name: string;
	source: NutSource;
}

function toDevice(r: any): UpsDevice {
	return {
		id: Number(r.id),
		name: r.name,
		source: {
			address: r.address,
			port: Number(r.port),
			ups: r.ups_name,
			username: r.username ?? null,
			password: r.password_secret ? decrypt(r.password_secret) : null,
		},
	};
}

export async function listUpsDevices(): Promise<UpsDevice[]> {
	return (await sql`SELECT * FROM ups_devices ORDER BY name`).map(toDevice);
}

export async function getUpsDevice(id: number): Promise<UpsDevice | null> {
	const [r] = await sql`SELECT * FROM ups_devices WHERE id = ${id}`;
	return r ? toDevice(r) : null;
}

export async function upsDeviceNamed(name: string): Promise<UpsDevice | null> {
	const [r] = await sql`SELECT * FROM ups_devices WHERE name = ${name}`;
	return r ? toDevice(r) : null;
}

export async function createUpsDevice(name: string, s: NutSource): Promise<number> {
	const secret = s.password === null ? null : encrypt(s.password);
	const [r] = await sql`INSERT INTO ups_devices (name, address, port, ups_name, username, password_secret)
		VALUES (${name}, ${s.address}, ${s.port}, ${s.ups}, ${s.username}, ${secret}) RETURNING id`;
	return Number(r.id);
}

export async function updateUpsDevice(id: number, name: string, s: NutSource): Promise<void> {
	const secret = s.password === null ? null : encrypt(s.password);
	await sql`UPDATE ups_devices SET name = ${name}, address = ${s.address}, port = ${s.port}, ups_name = ${s.ups},
		username = ${s.username}, password_secret = ${secret} WHERE id = ${id}`;
}

export async function deleteUpsDevice(id: number): Promise<void> {
	await sql`DELETE FROM ups_devices WHERE id = ${id}`;
}

/** Which UPS powers a host, and when it shuts down. */
export interface HostPower {
	hostId: number;
	deviceId: number;
	policy: UpsPolicy;
}

function toPower(r: any): HostPower {
	return {
		hostId: Number(r.host_id),
		deviceId: Number(r.device_id),
		policy: { chargePercent: Number(r.charge_percent), runtimeMinutes: Number(r.runtime_minutes), batteryMinutes: Number(r.battery_minutes) },
	};
}

export async function getHostPower(hostId: number): Promise<HostPower | null> {
	const [r] = await sql`SELECT * FROM host_power WHERE host_id = ${hostId}`;
	return r ? toPower(r) : null;
}

export async function listHostPower(): Promise<HostPower[]> {
	return (await sql`SELECT * FROM host_power ORDER BY host_id`).map(toPower);
}

export async function setHostPower(hostId: number, power: { deviceId: number; policy: UpsPolicy } | null): Promise<void> {
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			await tx`DELETE FROM host_power WHERE host_id = ${hostId}`;
			if (power === null) return;
			const p = power.policy;
			await tx`INSERT INTO host_power (host_id, device_id, charge_percent, runtime_minutes, battery_minutes)
				VALUES (${hostId}, ${power.deviceId}, ${p.chargePercent}, ${p.runtimeMinutes}, ${p.batteryMinutes})`;
		}),
	);
}

/** What a host's agent should watch, or null when no UPS powers it. */
export async function powerConfigFor(hostId: number): Promise<PowerConfig | null> {
	const power = await getHostPower(hostId);
	if (!power) return null;
	const device = await getUpsDevice(power.deviceId);
	return device ? { label: device.name, source: device.source, policy: power.policy } : null;
}
