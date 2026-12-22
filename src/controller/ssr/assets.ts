import styles from "./styles.css" with { type: "text" };
import terminalStyles from "@xterm/xterm/css/xterm.css" with { type: "text" };

declare const CLIENT_BUNDLE: string | undefined;
declare const EDITOR_BUNDLE: string | undefined;
declare const CONSOLE_BUNDLE: string | undefined;

export interface Asset {
	path: string;
	body: string;
	type: string;
}

function hash(text: string): string {
	return new Bun.CryptoHasher("blake2b256").update(text).digest("hex").slice(0, 12);
}

/** Compiled binaries carry the bundles through --define. A source checkout builds them on start. */
async function bundle(entry: string): Promise<string> {
	const result = await Bun.build({ entrypoints: [`${import.meta.dir}/../../web/${entry}`], target: "browser", format: "esm", minify: true });
	if (!result.success) throw new Error(`Bundling ${entry} failed: ${result.logs.map((l) => l.message).join("\n")}`);
	return await result.outputs[0]!.text();
}

const [script, editor, terminal] = await Promise.all([
	typeof CLIENT_BUNDLE === "string" ? CLIENT_BUNDLE : bundle("app.ts"),
	typeof EDITOR_BUNDLE === "string" ? EDITOR_BUNDLE : bundle("editor.ts"),
	typeof CONSOLE_BUNDLE === "string" ? CONSOLE_BUNDLE : bundle("console.ts"),
]);

export const assets = {
	css: { path: `/assets/styles-${hash(styles)}.css`, body: styles, type: "text/css; charset=utf-8" } as Asset,
	js: { path: `/assets/app-${hash(script)}.js`, body: script, type: "text/javascript; charset=utf-8" } as Asset,
	editor: { path: `/assets/editor-${hash(editor)}.js`, body: editor, type: "text/javascript; charset=utf-8" } as Asset,
	console: { path: `/assets/console-${hash(terminal)}.js`, body: terminal, type: "text/javascript; charset=utf-8" } as Asset,
	consoleCss: { path: `/assets/xterm-${hash(terminalStyles)}.css`, body: terminalStyles, type: "text/css; charset=utf-8" } as Asset,
};

// The logo: a box with rabbit ears, an entrance and an exit window, and "hop" lines fading out on both sides.
export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="fl"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff"/></linearGradient><linearGradient id="fr"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs><rect width="32" height="32" rx="7" fill="#2563eb"/><rect x="3.17" y="22.3" width="7.6" height="1.2" rx=".6" fill="url(#fl)"/><rect x="21.23" y="22.3" width="7.6" height="1.2" rx=".6" fill="url(#fr)"/><rect x="5.77" y="24.3" width="5" height=".7" rx=".35" fill="url(#fl)" fill-opacity=".8"/><rect x="21.23" y="24.3" width="5" height=".7" rx=".35" fill="url(#fr)" fill-opacity=".8"/><g fill="#fff"><path d="M12.1 16.37C9.39 11.06 8.74 4.15 11.23 3.76C13.71 3.36 15.24 10.14 14.3 16.03Z"/><path d="M17.7 16.03C16.76 10.14 18.29 3.36 20.77 3.76C23.26 4.15 22.61 11.06 19.9 16.37Z"/></g><path d="M16.4 14.01L22.03 17.26A.8 .8 0 0 1 22.43 17.95L22.43 24.45A.8 .8 0 0 1 22.03 25.14L16.4 28.39A.8 .8 0 0 1 15.6 28.39L9.97 25.14A.8 .8 0 0 1 9.57 24.45L9.57 17.95A.8 .8 0 0 1 9.97 17.26L15.6 14.01A.8 .8 0 0 1 16.4 14.01Z" fill="#fff"/><path d="M16 21.2L22.32 17.55A.8 .8 0 0 1 22.43 17.95L22.43 24.45A.8 .8 0 0 1 22.03 25.14L16.4 28.39A.8 .8 0 0 1 15.6 28.39L9.97 25.14A.8 .8 0 0 1 9.57 24.45L9.57 17.95A.8 .8 0 0 1 9.68 17.55Z" fill="#2563eb" fill-opacity=".14"/><path d="M16 21.2L22.32 17.55A.8 .8 0 0 1 22.43 17.95L22.43 24.45A.8 .8 0 0 1 22.03 25.14L16.4 28.39A.8 .8 0 0 1 16 28.5Z" fill="#2563eb" fill-opacity=".2"/><path d="M14.07 22.12L11.73 20.77L11.73 23.67L14.07 25.02Z" fill="#2563eb" stroke="#2563eb" stroke-width=".5" stroke-linejoin="round"/><path d="M17.93 22.12L20.27 20.77L20.27 23.67L17.93 25.02Z" fill="#2563eb" stroke="#2563eb" stroke-width=".5" stroke-linejoin="round"/><rect x="11.48" y="22.3" width="2.84" height="1.2" fill="#fff" fill-opacity=".3"/><rect x="17.68" y="22.3" width="2.84" height="1.2" fill="#fff" fill-opacity=".3"/></svg>`;
