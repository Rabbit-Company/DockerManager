import { stat } from "node:fs/promises";
import { join } from "node:path";
import { canSelfUpdate, VERSION } from "../shared/version.ts";
import { config } from "./config.ts";
import { audit } from "./db/audit.ts";
import type { Hub } from "./hub.ts";
import { ApiError } from "./lib/errors.ts";

const hashes = new Map<string, { size: number; mtime: number; sha256: string }>();

/** SHA-256 of each agent build this controller serves. Kept until a file changes. */
export async function agentHashes(dir = config.agents.downloads): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const arch of ["x64", "arm64"]) {
		const path = join(dir, `agent-linux-${arch}`);
		const info = await stat(path).catch(() => null);
		if (!info) continue;
		const cached = hashes.get(path);
		if (cached && cached.size === info.size && cached.mtime === info.mtimeMs) {
			out[arch] = cached.sha256;
			continue;
		}
		const hasher = new Bun.CryptoHasher("sha256");
		const reader = Bun.file(path).stream().getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			hasher.update(value);
		}
		const sha256 = hasher.digest("hex");
		hashes.set(path, { size: info.size, mtime: info.mtimeMs, sha256 });
		out[arch] = sha256;
	}
	return out;
}

/** Asks an agent to replace itself with this controller's build. It restarts and reconnects a few seconds later. */
export async function updateAgent(hub: Hub, hostId: number, user: { id: number | null; ip: string | null }, dir?: string): Promise<string> {
	const from = hub.facts(hostId)?.agentVersion ?? "unknown";
	const target = `${from} -> ${VERSION}`;
	try {
		if (!hub.isOnline(hostId)) throw new ApiError(409, "offline", "The agent is offline.");
		if (!canSelfUpdate(from))
			throw new ApiError(409, "too_old", `Agent ${from} cannot update itself. Run the command below on the host once, later updates work from here.`);
		const sha256 = await agentHashes(dir);
		if (Object.keys(sha256).length === 0) throw new ApiError(500, "no_build", "This controller has no agent builds to send. Run bun run build.");
		await hub.request(hostId, "agent.update", { version: VERSION, sha256 }, 300_000);
		await audit({ userId: user.id, hostId, action: "agent.update", target, ip: user.ip });
		return VERSION;
	} catch (err) {
		await audit({ userId: user.id, hostId, action: "agent.update", target, ok: false, detail: (err as Error).message, ip: user.ip });
		throw err;
	}
}
