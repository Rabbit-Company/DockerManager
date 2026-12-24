/** The host of each alert firing right now (null for the controller's own), kept in memory so every page header can show a count without a query. */
let firing: (number | null)[] = [];

export function setFiring(hosts: (number | null)[]): void {
	firing = [...hosts];
}

/** How many alerts fire, of those a page's reader may see. */
export function firingCount(sees: (hostId: number | null) => boolean = () => true): number {
	return firing.filter(sees).length;
}
