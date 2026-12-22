import { AsyncLocalStorage } from "node:async_hooks";
import { setDisplaySource, type Display } from "../shared/display.ts";
import type { User } from "./db/users.ts";
import type { AppMiddleware } from "./types.ts";

/** Each request gets its own slot, filled once the signed in user is known. */
const requests = new AsyncLocalStorage<{ display?: Display }>();

setDisplaySource(() => requests.getStore()?.display);

/** Runs every request in its own scope, so sizes and times on a page follow the settings of the user who asked for it. */
export function displayScope(): AppMiddleware {
	return (_ctx, next) => requests.run({}, next);
}

/** Makes the rest of this request format sizes and times the way this user chose. */
export function useDisplayOf(user: User): void {
	const slot = requests.getStore();
	if (slot) slot.display = { sizeUnit: user.prefs.sizeUnit, timeZone: user.prefs.timeZone ?? undefined, clock: user.prefs.clock };
}
