import { chmod, rename, rm, writeFile } from "node:fs/promises";

export interface SelfUpdateInput {
	/** Address of the controller, where the binaries are downloaded from. */
	controller: string;
	/** The version the new binary must report. */
	version: string;
	/** SHA-256 of each build the controller serves, keyed x64 and arm64. */
	sha256: Record<string, string>;
}

export interface SelfUpdateEnv {
	/** The running binary, which is replaced. */
	execPath: string;
	/** Runs as a compiled binary, not with bun from a source checkout. */
	compiled: boolean;
	/** systemd started it, so it is started again after it exits. */
	underSystemd: boolean;
	arch: "x64" | "arm64";
	fetch: typeof fetch;
	/** Ends the process once the answer is sent. */
	exit: () => void;
	exitDelayMs?: number;
}

export function currentEnv(): SelfUpdateEnv {
	return {
		execPath: process.execPath,
		compiled: Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/"),
		underSystemd: typeof process.env.INVOCATION_ID === "string" && process.env.INVOCATION_ID.length > 0,
		arch: process.arch === "arm64" ? "arm64" : "x64",
		fetch,
		exit: () => process.exit(0),
	};
}

/**
 * Replaces the agent binary with the one the controller serves, then exits so
 * systemd starts the new one. The download must match the hash the controller
 * sent and report the expected version before it replaces anything.
 */
export async function selfUpdate(input: SelfUpdateInput, env: SelfUpdateEnv = currentEnv()): Promise<{ version: string }> {
	if (!env.compiled) throw new Error("This agent runs from a source checkout. Update it with git pull and restart it.");
	if (!env.underSystemd) throw new Error("This agent does not run as the dockermanager-agent service, so nothing would start it again. Update it by hand.");
	const expected = input.sha256[env.arch];
	if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) throw new Error(`The controller has no agent build for ${env.arch}.`);
	if (!/^\d+\.\d+\.\d+[\w.-]*$/.test(input.version)) throw new Error("Unknown version.");

	const url = new URL(`/downloads/agent-linux-${env.arch}`, input.controller);
	const response = await env.fetch(url, { signal: AbortSignal.timeout(300_000) });
	if (!response.ok) throw new Error(`Downloading the agent failed with ${response.status}.`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	if (actual !== expected) throw new Error("The downloaded agent does not match the controller's checksum, so nothing was changed.");

	const next = `${env.execPath}.new`;
	try {
		await writeFile(next, bytes, { mode: 0o755 });
		await chmod(next, 0o755);
		const check = Bun.spawn([next, "version"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const timer = setTimeout(() => check.kill(), 15_000);
		const [out, code] = await Promise.all([new Response(check.stdout).text(), check.exited]);
		clearTimeout(timer);
		const reported = out.trim();
		if (code !== 0 || reported !== input.version)
			throw new Error(
				code !== 0
					? "The downloaded agent does not start on this host, so nothing was changed."
					: `The controller serves agent ${reported || "unknown"}, not ${input.version}. Build the agents again on the controller.`,
			);
		await rename(next, env.execPath);
	} catch (err) {
		await rm(next, { force: true });
		throw err;
	}
	setTimeout(env.exit, env.exitDelayMs ?? 1000);
	return { version: input.version };
}
