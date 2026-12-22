import type { Web } from "@rabbit-company/web";
import { randomBytes } from "node:crypto";
import { fileNameProblem, MAX_CHUNK_BYTES, MAX_UPLOAD_BYTES, splitPath } from "../../../shared/files.ts";
import { checkCsrf, clientIp, field, formData, page, redirect, type Auth } from "../../auth.ts";
import { audit } from "../../db/audit.ts";
import { getHost, type Host } from "../../db/hosts.ts";
import { getShare, type Share } from "../../db/shares.ts";
import type { Hub } from "../../hub.ts";
import { safeEqual } from "../../lib/crypto.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import { shell } from "../../ssr/layout.ts";
import { filesHref, filesPage } from "../../ssr/pages/files.ts";
import type { AppContext, AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

const PIECE_TIMEOUT_MS = 60_000;

/** A path inside a share as typed in a link or form, normalized, or an error page for one that tries to leave. */
function cleanPath(raw: string | null | undefined): string {
	try {
		return splitPath(raw ?? "").join("/");
	} catch (err) {
		throw new ApiError(400, "bad_path", (err as Error).message);
	}
}

function parentOf(path: string): string {
	return path.split("/").slice(0, -1).join("/");
}

/** The file browser of a share: admins only, inside the share's folder only, the agent checks both again. */
export function fileRoutes(app: Web<AppState>, hub: Hub): void {
	const load = async (ctx: AppContext, auth: Auth): Promise<{ host: Host; share: Share }> => {
		if (auth.user.role !== "admin") throw new ApiError(403, "forbidden", "Only admins can browse shared files.");
		const host = await getHost(intParam(ctx.params.id));
		if (!host) throw notFound("This host does not exist.");
		const share = await getShare(host.id, intParam(ctx.params.sid));
		if (!share) throw notFound("This share does not exist.");
		if (!host.fileSharing) throw new ApiError(400, "sharing_off", "File sharing is off for this host.");
		return { host, share };
	};

	app.get("/hosts/:id/shares/:sid/files", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const { host, share } = await load(ctx, auth);
		const path = cleanPath(new URL(ctx.req.url).searchParams.get("path"));
		let list = null;
		let error: string | null = null;
		try {
			list = await hub.request(host.id, "files.list", { share: share.path, path }, PIECE_TIMEOUT_MS);
		} catch (err) {
			error = (err as Error).message;
		}
		const tree = await treeHosts(hub);
		const content = filesPage({ hostId: host.id, csrf: auth.session.csrf, share, path, list, error });
		return page(
			shell(
				{
					title: `Files in ${share.name}`,
					crumbs: [
						{ label: "Datacenter", href: "/" },
						{ label: host.name, href: `/hosts/${host.id}?tab=shares` },
						{ label: share.name, href: filesHref(host.id, share.id, "") },
						{ label: "Files" },
					],
					hostId: host.id,
					auth,
					tree,
					flash: popFlash(auth),
				},
				content,
			),
		);
	});

	app.get("/hosts/:id/shares/:sid/files/download", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const { host, share } = await load(ctx, auth);
		const path = cleanPath(new URL(ctx.req.url).searchParams.get("path"));
		const name = path.split("/").pop();
		if (!name) throw new ApiError(400, "bad_path", "Pick a file.");
		const read = (offset: number) => hub.request(host.id, "files.read", { share: share.path, path, offset, length: MAX_CHUNK_BYTES }, PIECE_TIMEOUT_MS);
		let first;
		try {
			first = await read(0);
		} catch (err) {
			flash(auth, { kind: "error", text: (err as Error).message });
			return redirect(filesHref(host.id, share.id, parentOf(path)));
		}
		await audit({ userId: auth.user.id, hostId: host.id, action: "files.download", target: `${share.name}/${path}`, ip: clientIp(ctx) });
		let offset = 0;
		let next: typeof first | null = first;
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const piece = next ?? (await read(offset));
					next = null;
					const bytes = Buffer.from(piece.data, "base64");
					offset += bytes.length;
					if (bytes.length > 0) controller.enqueue(new Uint8Array(bytes));
					if (piece.eof || bytes.length === 0) controller.close();
				} catch (err) {
					controller.error(err);
				}
			},
		});
		return new Response(body, {
			headers: {
				"Content-Type": "application/octet-stream",
				"Content-Length": String(first.size),
				"Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			},
		});
	});

	/** Uploads come from the page's script as a plain body, one file per request. Answers in plain text. */
	app.post("/hosts/:id/shares/:sid/files/upload", async (ctx) => {
		const text = (message: string, status: number) => new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return text("Sign in again.", 401);
		const token = ctx.req.headers.get("x-csrf-token") ?? "";
		if (!token || !safeEqual(token, auth.session.csrf)) return text("This page expired. Reload it and try again.", 403);
		const { host, share } = await load(ctx, auth);
		const params = new URL(ctx.req.url).searchParams;
		const dir = cleanPath(params.get("path"));
		const name = params.get("name") ?? "";
		const problem = fileNameProblem(name);
		if (problem) return text(problem, 400);
		const length = Number(ctx.req.headers.get("content-length") ?? "0");
		if (length > MAX_UPLOAD_BYTES) return text("That file is too large.", 413);
		const path = dir === "" ? name : `${dir}/${name}`;
		const upload = randomBytes(16).toString("hex");
		const reader = ctx.req.body?.getReader();
		let offset = 0;
		let pending: Uint8Array[] = [];
		let pendingBytes = 0;
		const send = async (done: boolean) => {
			const all = Buffer.concat(pending);
			let at = 0;
			// Whole pieces while more is coming, the rest with the last one.
			while (all.length - at >= MAX_CHUNK_BYTES || (done && at <= all.length)) {
				const piece = all.subarray(at, Math.min(all.length, at + MAX_CHUNK_BYTES));
				const last = done && at + piece.length >= all.length;
				await hub.request(host.id, "files.write", { share: share.path, path, upload, offset, data: piece.toString("base64"), done: last }, PIECE_TIMEOUT_MS);
				offset += piece.length;
				at += piece.length;
				if (last) break;
			}
			pending = [all.subarray(at)];
			pendingBytes = all.length - at;
		};
		try {
			for (;;) {
				const chunk = reader ? await reader.read() : { done: true as const, value: undefined };
				if (chunk.value) {
					pending.push(chunk.value);
					pendingBytes += chunk.value.length;
					if (offset + pendingBytes > MAX_UPLOAD_BYTES) throw new Error("That file is too large.");
					if (pendingBytes >= MAX_CHUNK_BYTES) await send(false);
				}
				if (chunk.done) break;
			}
			await send(true);
		} catch (err) {
			await hub.request(host.id, "files.abort", { upload }, PIECE_TIMEOUT_MS).catch(() => {});
			await audit({
				userId: auth.user.id,
				hostId: host.id,
				action: "files.upload",
				target: `${share.name}/${path}`,
				ok: false,
				detail: (err as Error).message,
				ip: clientIp(ctx),
			});
			return text((err as Error).message, 400);
		}
		await audit({
			userId: auth.user.id,
			hostId: host.id,
			action: "files.upload",
			target: `${share.name}/${path}`,
			detail: `${offset} bytes`,
			ip: clientIp(ctx),
		});
		return text("Uploaded.", 200);
	});

	const change = (what: "mkdir" | "rename" | "delete") =>
		app.post(`/hosts/:id/shares/:sid/files/${what}`, async (ctx) => {
			const auth = await requireAuth(ctx);
			if (auth instanceof Response) return auth;
			const form = await formData(ctx);
			checkCsrf(auth, form);
			const { host, share } = await load(ctx, auth);
			const path = cleanPath(field(form, "path"));
			const name = (field(form, "name") ?? "").trim();
			const back = redirect(filesHref(host.id, share.id, what === "mkdir" ? path : parentOf(path)));
			try {
				let done = "";
				if (what === "mkdir") {
					const problem = fileNameProblem(name);
					if (problem) throw new Error(problem);
					await hub.request(host.id, "files.mkdir", { share: share.path, path: path === "" ? name : `${path}/${name}` }, PIECE_TIMEOUT_MS);
					done = `Folder ${name} created.`;
				} else if (what === "rename") {
					await hub.request(host.id, "files.rename", { share: share.path, path, name }, PIECE_TIMEOUT_MS);
					done = `Renamed to ${name}.`;
				} else {
					const { recycled } = await hub.request(host.id, "files.delete", { share: share.path, path }, 10 * 60_000);
					done = recycled ? "Moved to the recycle bin." : "Deleted.";
				}
				await audit({
					userId: auth.user.id,
					hostId: host.id,
					action: `files.${what}`,
					target: `${share.name}/${path}${name ? ` -> ${name}` : ""}`,
					ip: clientIp(ctx),
				});
				flash(auth, { kind: "ok", text: done });
			} catch (err) {
				flash(auth, { kind: "error", text: (err as Error).message });
			}
			return back;
		});
	change("mkdir");
	change("rename");
	change("delete");
}
