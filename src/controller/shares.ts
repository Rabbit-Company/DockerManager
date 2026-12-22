import type { AppliedShares, SharesStatus } from "../shared/shares.ts";
import { audit } from "./db/audit.ts";
import type { Host } from "./db/hosts.ts";
import { listShares, sharesConfigFor } from "./db/shares.ts";
import type { Hub } from "./hub.ts";

export function sharingProblem(host: Pick<Host, "fileSharing">, online: boolean): string | null {
	if (!host.fileSharing) return "File sharing is off for this host. Turn it on in the host's Settings tab.";
	if (!online) return "The agent is offline, so shares cannot be changed now.";
	return null;
}

/** Agents before shares answer with an unknown method. */
export function agentMessage(err: unknown): string {
	const message = (err as Error).message ?? String(err);
	return /unknown method|not supported/i.test(message) ? "Update the agent on this host to use shares." : message;
}

export class ShareOperations {
	constructor(private readonly hub: Hub) {}

	async status(host: Host): Promise<SharesStatus> {
		const shares = await listShares(host.id);
		return this.hub.request(host.id, "shares.inspect", { shares: shares.map((s) => ({ name: s.name, path: s.path, mount: s.mount })) }, 30_000);
	}

	/** Sends the whole setup to the agent. The digest lets the Shares tab tell when the host has an older one. */
	async apply(host: Host, user: { id: number; ip: string | null }, reason: string): Promise<AppliedShares> {
		const config = await sharesConfigFor(host.id);
		try {
			const result = await this.hub.request(host.id, "shares.apply", config, 180_000);
			await audit({
				userId: user.id,
				hostId: host.id,
				action: "shares.apply",
				target: reason,
				detail: result.skipped.length > 0 ? `left out ${result.skipped.join(", ")}` : null,
				ip: user.ip,
			});
			return result;
		} catch (err) {
			await audit({ userId: user.id, hostId: host.id, action: "shares.apply", target: reason, ok: false, detail: agentMessage(err), ip: user.ip });
			throw new Error(agentMessage(err));
		}
	}

	/** Starts giving a share's folder and its files to the share's owner. Runs on in the background on the host. */
	async giveToOwner(host: Host, share: { name: string; path: string; mount: string; owner: string }, user: { id: number; ip: string | null }): Promise<void> {
		try {
			await this.hub.request(host.id, "shares.owner", { path: share.path, mount: share.mount, owner: share.owner }, 30_000);
			await audit({
				userId: user.id,
				hostId: host.id,
				action: "share.owner",
				target: share.name,
				detail: `chown -R ${share.owner} ${share.path}`,
				ip: user.ip,
			});
		} catch (err) {
			await audit({ userId: user.id, hostId: host.id, action: "share.owner", target: share.name, ok: false, detail: agentMessage(err), ip: user.ip });
			throw new Error(agentMessage(err));
		}
	}

	/** The digest the host should have now. */
	async digest(host: Host): Promise<string> {
		return (await sharesConfigFor(host.id)).digest;
	}
}
