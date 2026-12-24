/** Counts bytes as they pass, for progress reports. */
export function counter(onBytes: (count: number) => void): TransformStream<Uint8Array, Uint8Array> {
	return new TransformStream({
		transform(chunk, controller) {
			onBytes(chunk.length);
			controller.enqueue(chunk);
		},
	});
}

/**
 * The size of folders and files as `du` counts it, for a progress estimate. It runs beside the job and is never waited
 * for; null when `du` is missing or prints nothing it can read.
 */
export async function measure(paths: string[]): Promise<number | null> {
	if (paths.length === 0) return 0;
	try {
		const proc = Bun.spawn(["du", "-s", "-b", "--", ...paths], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const text = await new Response(proc.stdout).text();
		await proc.exited;
		let total = 0;
		let found = false;
		for (const line of text.split("\n")) {
			const size = /^(\d+)\t/.exec(line);
			if (!size) continue;
			total += Number(size[1]);
			found = true;
		}
		return found ? total : null;
	} catch {
		return null;
	}
}
