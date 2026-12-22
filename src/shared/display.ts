/**
 * How sizes and times read for the person looking at a page. The controller fills it per request
 * from the signed in user's settings, the browser from the page's meta tags. Anything else, such as
 * the agent, gets the defaults.
 */

/** binary: 1 GB is 1024 MB, like Docker and Windows. iec: the same sizes labelled GiB. decimal: 1 GB is 1000 MB, like disk makers. */
export type SizeUnit = "binary" | "iec" | "decimal";
export type Clock = "24h" | "12h";
export type Theme = "system" | "light" | "dark";

export const SIZE_UNITS: readonly SizeUnit[] = ["binary", "iec", "decimal"];
export const CLOCKS: readonly Clock[] = ["24h", "12h"];
export const THEMES: readonly Theme[] = ["system", "light", "dark"];

export interface Display {
	sizeUnit: SizeUnit;
	/** An IANA zone such as Europe/Ljubljana. Undefined means the zone of the process itself. */
	timeZone: string | undefined;
	clock: Clock;
}

export const DEFAULT_DISPLAY: Display = { sizeUnit: "binary", timeZone: undefined, clock: "24h" };

let source: () => Display | undefined = () => undefined;

/** Called once by the controller and once by the browser, to say where the current display settings come from. */
export function setDisplaySource(read: () => Display | undefined): void {
	source = read;
}

export function display(): Display {
	return source() ?? DEFAULT_DISPLAY;
}

export function isSizeUnit(value: unknown): value is SizeUnit {
	return SIZE_UNITS.includes(value as SizeUnit);
}

export function isClock(value: unknown): value is Clock {
	return CLOCKS.includes(value as Clock);
}

export function isTheme(value: unknown): value is Theme {
	return THEMES.includes(value as Theme);
}

/** True for a zone name this runtime knows, such as America/New_York or UTC. */
export function isTimeZone(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
	try {
		new Intl.DateTimeFormat("en", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}
