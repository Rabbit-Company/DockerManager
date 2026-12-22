import { MAX_UPLOAD_BYTES, type FileList } from "../../../shared/files.ts";
import { bytes } from "../../../shared/units.ts";
import type { Share } from "../../db/shares.ts";
import { dateTime } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";

function csrfField(csrf: string): SafeHtml {
	return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

/** The link to a folder or file inside a share's browser. */
export function filesHref(hostId: number, shareId: number, path: string, action = ""): string {
	const base = `/hosts/${hostId}/shares/${shareId}/files${action ? `/${action}` : ""}`;
	return path === "" ? base : `${base}?path=${encodeURIComponent(path)}`;
}

function crumbs(hostId: number, share: Share, parts: string[]): SafeHtml {
	return html`<nav class="path-crumbs mono" aria-label="Folder">
		<a href="${filesHref(hostId, share.id, "")}">${share.name}</a>${parts.map((part, i) => {
			const path = parts.slice(0, i + 1).join("/");
			return html` / ${i === parts.length - 1 ? html`<strong>${part}</strong>` : html`<a href="${filesHref(hostId, share.id, path)}">${part}</a>`}`;
		})}
	</nav>`;
}

function when(ms: number): string {
	return dateTime(ms, false);
}

export function filesPage(input: { hostId: number; csrf: string; share: Share; path: string; list: FileList | null; error?: string | null }): SafeHtml {
	const { hostId, share, path, list } = input;
	const parts = path.split("/").filter(Boolean);
	const join = (name: string) => (path === "" ? name : `${path}/${name}`);
	const action = (what: string) => `/hosts/${hostId}/shares/${share.id}/files/${what}`;
	return html`<div class="stack">
		<section class="panel stack">
			<div class="actions">
				<h2>Files in ${share.name}</h2>
				<a class="button small push-end" href="/hosts/${hostId}?tab=shares">Back to shares</a>
			</div>
			${crumbs(hostId, share, parts)} ${input.error ? html`<p class="flash flash-error" role="alert">${input.error}</p>` : ""}
			${
				!list
					? ""
					: list.entries.length === 0
						? html`<p class="muted">This folder is empty.</p>`
						: html`<div class="table-wrap">
								<table class="table">
									<thead>
										<tr>
											<th>Name</th>
											<th>Size</th>
											<th>Modified</th>
											<th></th>
										</tr>
									</thead>
									<tbody>
										${list.entries.map((e) => {
											const p = join(e.name);
											return html`<tr>
												<td class="mono">
													${
														e.kind === "dir"
															? html`<a href="${filesHref(hostId, share.id, p)}">${e.name}/</a>`
															: e.kind === "file"
																? html`<a href="${filesHref(hostId, share.id, p, "download")}" download>${e.name}</a>`
																: html`${e.name} <span class="muted small">${e.kind === "link" ? "link" : "special"}</span>`
													}
												</td>
												<td class="nowrap">${e.size === null ? "" : bytes(e.size)}</td>
												<td class="nowrap">${when(e.modifiedMs)}</td>
												<td>
													<div class="actions">
														<details data-menu class="file-menu">
															<summary class="button small">Rename</summary>
															<form method="post" action="${action("rename")}" class="menu stack">
																${csrfField(input.csrf)}
																<input type="hidden" name="path" value="${p}" />
																<label>New name <input name="name" required maxlength="255" value="${e.name}" /></label>
																<div><button class="button small primary" type="submit">Rename</button></div>
															</form>
														</details>
														<details data-menu class="file-menu">
															<summary class="button small danger">Delete</summary>
															<form method="post" action="${action("delete")}" class="menu stack">
																${csrfField(input.csrf)}
																<input type="hidden" name="path" value="${p}" />
																<p class="small">
																	${
																		list.recycle && !p.startsWith(".recycle")
																			? html`Move <strong>${e.name}</strong> to the recycle bin?`
																			: html`Delete <strong>${e.name}</strong>${e.kind === "dir" ? " and everything in it" : ""} for good?`
																	}
																</p>
																<div><button class="button small danger" type="submit">Delete</button></div>
															</form>
														</details>
													</div>
												</td>
											</tr>`;
										})}
									</tbody>
								</table>
							</div>`
			}
			${list?.truncated ? html`<p class="muted small">This folder holds more entries than the first 5000 shown here.</p>` : ""}
		</section>
		${
			list
				? html`<div class="columns">
						<section class="panel stack">
							<h2>Upload</h2>
							<form class="stack" data-upload="${action("upload")}" data-path="${path}" data-csrf="${input.csrf}" data-max="${MAX_UPLOAD_BYTES}">
								<input type="file" name="files" multiple required />
								<div><button class="button primary" type="submit">Upload</button></div>
								<p class="muted small" data-upload-status>Files up to ${bytes(MAX_UPLOAD_BYTES)}. A file whose name is taken is skipped.</p>
							</form>
						</section>
						<section class="panel stack">
							<h2>New folder</h2>
							<form method="post" action="${action("mkdir")}" class="stack">
								${csrfField(input.csrf)}
								<input type="hidden" name="path" value="${path}" />
								<label>Name <input name="name" required maxlength="255" /></label>
								<div><button class="button" type="submit">Create folder</button></div>
							</form>
						</section>
					</div>`
				: ""
		}
	</div>`;
}
