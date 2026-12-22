import { DEFAULT_DISPLAY, isClock, isSizeUnit, setDisplaySource, type Display } from "../shared/display.ts";
import { isNetworkUnit, type NetworkUnit } from "../shared/units.ts";

function meta(name: string): string | undefined {
	return typeof document !== "undefined" ? document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content || undefined : undefined;
}

/** The signed in user's choices from Settings, which the server puts on every page. */
export function networkUnit(): NetworkUnit {
	const value = meta("network-unit");
	return isNetworkUnit(value) ? value : "bits";
}

let cached: Display | null = null;

/** Sizes, the time zone and the clock the page was rendered with, so values the browser writes read the same. */
export function pageDisplay(): Display {
	if (cached) return cached;
	const size = meta("size-unit");
	const clock = meta("clock");
	cached = {
		sizeUnit: isSizeUnit(size) ? size : DEFAULT_DISPLAY.sizeUnit,
		timeZone: meta("time-zone"),
		clock: isClock(clock) ? clock : DEFAULT_DISPLAY.clock,
	};
	return cached;
}

setDisplaySource(pageDisplay);
