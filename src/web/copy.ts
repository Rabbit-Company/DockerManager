/** What copying needs from the browser, passed in so it can be tested without one. */
export interface CopyEnv {
	/** Present only on HTTPS and localhost. */
	clipboard?: { writeText(text: string): Promise<void> } | undefined;
	secure: boolean;
	document: Document;
}

/**
 * Copies text to the clipboard. The Clipboard API exists only in secure contexts, so on plain HTTP this falls back to
 * copying from a hidden text field with execCommand, which browsers still support there. Returns false when neither works.
 */
export async function copyText(text: string, env: CopyEnv): Promise<boolean> {
	if (env.secure && env.clipboard) {
		try {
			await env.clipboard.writeText(text);
			return true;
		} catch {}
	}
	const doc = env.document;
	const area = doc.createElement("textarea");
	area.value = text;
	area.setAttribute("readonly", "");
	area.setAttribute("aria-hidden", "true");
	area.style.position = "fixed";
	area.style.top = "0";
	area.style.left = "0";
	area.style.opacity = "0";
	const focused = doc.activeElement as HTMLElement | null;
	doc.body.append(area);
	area.focus();
	area.select();
	let copied = false;
	try {
		copied = doc.execCommand("copy");
	} catch {}
	area.remove();
	focused?.focus?.();
	return copied;
}

/** Selects an element's text, so the person can press Ctrl+C when copying failed. */
export function selectText(element: Element, doc: Document): void {
	const selection = doc.defaultView?.getSelection();
	if (!selection) return;
	const range = doc.createRange();
	range.selectNodeContents(element);
	selection.removeAllRanges();
	selection.addRange(range);
}
