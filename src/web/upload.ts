/** Sends the chosen files one by one as plain request bodies, so large files are streamed, not held in memory. */
export function uploadForms(): void {
	for (const form of document.querySelectorAll<HTMLFormElement>("form[data-upload]")) {
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			void upload(form);
		});
	}
}

async function upload(form: HTMLFormElement): Promise<void> {
	const input = form.querySelector<HTMLInputElement>('input[type="file"]');
	const status = form.querySelector<HTMLElement>("[data-upload-status]");
	const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
	const files = [...(input?.files ?? [])];
	const max = Number(form.dataset.max ?? "0");
	if (files.length === 0 || !status) return;
	if (button) button.disabled = true;
	const problems: string[] = [];
	for (const [i, file] of files.entries()) {
		if (max > 0 && file.size > max) {
			problems.push(`${file.name}: too large`);
			continue;
		}
		status.textContent = `Uploading ${file.name} (${i + 1} of ${files.length})…`;
		const url = `${form.dataset.upload}?path=${encodeURIComponent(form.dataset.path ?? "")}&name=${encodeURIComponent(file.name)}`;
		try {
			const res = await fetch(url, {
				method: "POST",
				body: file,
				headers: { "Content-Type": "application/octet-stream", "X-CSRF-Token": form.dataset.csrf ?? "" },
				credentials: "same-origin",
			});
			if (!res.ok) problems.push(`${file.name}: ${(await res.text()).slice(0, 200) || res.statusText}`);
		} catch (err) {
			problems.push(`${file.name}: ${(err as Error).message}`);
		}
	}
	if (problems.length === 0) {
		location.reload();
		return;
	}
	status.textContent = `Not uploaded: ${problems.join("; ")}`;
	status.classList.add("warn-text");
	if (button) button.disabled = false;
}
