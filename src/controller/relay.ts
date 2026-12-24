import type { Hub } from "./hub.ts";

/** How long one side of a part waits for the other before the transfer gives up. */
const PAIR_TIMEOUT_MS = 120_000;
/** How long the target may take to write one item that came through here. */
const PULL_TIMEOUT_MS = 24 * 3_600_000;

interface Offer {
	stream: ReadableStream<Uint8Array>;
	last: boolean;
	/** Called when the target takes the part, which ends the wait for it. */
	claim: () => void;
}

interface RelaySession {
	source: number;
	target: number;
	/** The target's write of each item, by sequence number, started with its first part. */
	pulls: Map<number, Promise<{ ok: true; result: unknown } | { ok: false; error: string }>>;
	offers: Map<string, Offer>;
	waiters: Map<string, (offer: Offer) => void>;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const failure = (status: number, message: string) => json({ error: "relay", message }, status);

/**
 * Carries a direct transfer between two agents that cannot reach each other. The source posts its encrypted data in
 * parts; the controller asks the target to fetch them and streams each part from one request into the other, so
 * nothing is stored here.
 */
export class Relay {
	private readonly sessions = new Map<string, RelaySession>();

	constructor(private readonly hub: Pick<Hub, "request">) {}

	open(session: string, source: number, target: number): void {
		this.sessions.set(session, { source, target, pulls: new Map(), offers: new Map(), waiters: new Map() });
	}

	close(session: string): void {
		const state = this.sessions.get(session);
		this.sessions.delete(session);
		for (const offer of state?.offers.values() ?? []) void offer.stream.cancel().catch(() => {});
	}

	/** A part from the source. The answer to the last part of an item is the target's result. */
	async post(hostId: number, session: string, seq: number, part: number, last: boolean, body: ReadableStream<Uint8Array> | null): Promise<Response> {
		const state = this.sessions.get(session);
		if (!state || state.source !== hostId) return failure(404, "This transfer is not open.");
		const key = `${seq}:${part}`;
		if (state.offers.has(key)) return failure(409, "This part was already sent.");
		if (part === 0 && !state.pulls.has(seq))
			state.pulls.set(
				seq,
				this.hub.request(state.target, "sync.pull", { session, seq }, PULL_TIMEOUT_MS).then(
					(result) => ({ ok: true as const, result }),
					(err: Error) => ({ ok: false as const, error: err.message }),
				),
			);
		const pull = state.pulls.get(seq);
		if (!pull) return failure(409, "This item has not started.");
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const piped = (body ?? new ReadableStream({ start: (controller) => controller.close() })).pipeTo(writable);
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Held open here until the target fetches the part; if it never does, the source hears so instead of waiting forever.
		const unclaimed = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("The target did not fetch the data in time.")), PAIR_TIMEOUT_MS);
		});
		const offer: Offer = { stream: readable, last, claim: () => clearTimeout(timer) };
		const waiter = state.waiters.get(key);
		if (waiter) {
			state.waiters.delete(key);
			waiter(offer);
		} else state.offers.set(key, offer);
		const failed = pull.then((outcome) => (outcome.ok ? new Promise<never>(() => {}) : Promise.reject(new Error(outcome.error))));
		try {
			await Promise.race([piped, failed, unclaimed]);
			if (!last) return json({ ok: true });
			const outcome = await pull;
			state.pulls.delete(seq);
			return outcome.ok ? json({ ok: true, result: outcome.result }) : failure(502, outcome.error);
		} catch (err) {
			state.offers.delete(key);
			void readable.cancel().catch(() => {});
			return failure(502, (err as Error).message);
		} finally {
			clearTimeout(timer);
		}
	}

	/** A part for the target, as soon as the source sends it. */
	async get(hostId: number, session: string, seq: number, part: number): Promise<Response> {
		const state = this.sessions.get(session);
		if (!state || state.target !== hostId) return failure(404, "This transfer is not open.");
		const key = `${seq}:${part}`;
		let offer = state.offers.get(key);
		if (offer) {
			state.offers.delete(key);
			offer.claim();
		} else {
			if (state.waiters.has(key)) return failure(409, "This part is already being fetched.");
			offer = await new Promise<Offer | undefined>((resolve) => {
				const timer = setTimeout(() => {
					state.waiters.delete(key);
					resolve(undefined);
				}, PAIR_TIMEOUT_MS);
				state.waiters.set(key, (found) => {
					clearTimeout(timer);
					found.claim();
					resolve(found);
				});
			});
			if (!offer) return failure(504, "The source did not send the data in time.");
		}
		return new Response(offer.stream, {
			headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-RabbitHop-Last": offer.last ? "1" : "0" },
		});
	}
}
