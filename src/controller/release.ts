import { existsSync } from "node:fs";
import { APP_NAME, isOlderVersion, VERSION } from "../shared/version.ts";

export const REPOSITORY = "Rabbit-Company/DockerManager";
const LATEST_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const TAG = /^v?(\d+)\.(\d+)\.(\d+)$/;

export interface Release {
	/** Without the leading v, such as 0.5.1. */
	version: string;
	tag: string;
	url: string;
	publishedAt: string | null;
}

export interface ReleaseState {
	latest: Release | null;
	checkedAt: string | null;
	error: string | null;
}

let state: ReleaseState = { latest: null, checkedAt: null, error: null };

export function releaseState(): ReleaseState {
	return state;
}

/** For tests. */
export function setReleaseState(next: ReleaseState): void {
	state = next;
}

/** The latest release when it is newer than this controller. */
export function newerRelease(current = VERSION): Release | null {
	return state.latest && isOlderVersion(current, state.latest.version) ? state.latest : null;
}

export type InstallKind = "script" | "docker" | "source";

/** How this controller was installed, to show the matching update command. */
export function installKind(execPath = process.execPath, inDocker = existsSync("/.dockerenv")): InstallKind {
	if (execPath === "/usr/local/bin/dockermanager-controller") return "script";
	if (inDocker || execPath === "/app/dist/controller") return "docker";
	return "source";
}

/** Asks GitHub for the latest release of DockerManager. Only reads, nothing is downloaded or installed. */
export class ReleaseCheck {
	/** Called after a check that found a release newer than this controller. */
	onNewer: ((release: Release) => void) | null = null;
	private checking: Promise<void> | null = null;

	constructor(
		private readonly fetcher: typeof fetch = fetch,
		private readonly url = LATEST_URL,
	) {}

	check(): Promise<void> {
		if (this.checking) return this.checking;
		this.checking = this.run().finally(() => {
			this.checking = null;
		});
		return this.checking;
	}

	private async run(): Promise<void> {
		const checkedAt = new Date().toISOString();
		try {
			const res = await this.fetcher(this.url, {
				headers: { Accept: "application/vnd.github+json", "User-Agent": `${APP_NAME}/${VERSION}` },
				signal: AbortSignal.timeout(15_000),
			});
			if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
			const body = (await res.json()) as { tag_name?: unknown; html_url?: unknown; published_at?: unknown; draft?: unknown; prerelease?: unknown };
			const tag = typeof body.tag_name === "string" ? body.tag_name.trim() : "";
			const match = TAG.exec(tag);
			if (!match || body.draft === true || body.prerelease === true) throw new Error("GitHub did not name a release.");
			const pinned = `https://github.com/${REPOSITORY}/releases/tag/${tag}`;
			const url = typeof body.html_url === "string" && body.html_url.startsWith(`https://github.com/${REPOSITORY}/releases/`) ? body.html_url : pinned;
			const publishedAt = typeof body.published_at === "string" && !Number.isNaN(Date.parse(body.published_at)) ? body.published_at : null;
			state = { latest: { version: match.slice(1, 4).join("."), tag, url, publishedAt }, checkedAt, error: null };
		} catch (err) {
			const message = (err as Error).name === "TimeoutError" ? "GitHub did not answer in time." : (err as Error).message;
			state = { latest: state.latest, checkedAt, error: message };
			return;
		}
		const newer = newerRelease();
		if (newer) this.onNewer?.(newer);
	}
}
