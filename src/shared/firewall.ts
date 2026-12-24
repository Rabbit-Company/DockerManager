export type FirewallScope = "host" | "containers";

export interface FirewallRule {
	action: "allow" | "deny";
	protocol: "tcp" | "udp" | "any";
	/** Single ports and ranges, such as [[22, 22], [8000, 8100]]. */
	ports: [number, number][];
	/** CIDR or null for anywhere. */
	source: string | null;
	scope: FirewallScope;
	comment: string | null;
	line: number;
}

export interface FirewallPolicy {
	rules: FirewallRule[];
	/** What happens to traffic to the host that no rule matches. */
	hostDefault: "accept" | "drop";
	/** What happens to new connections to published container ports that no rule matches. */
	containerDefault: "accept" | "drop";
	/**
	 * The port the SSH settings guard. Rules of its own come before the others: with an allow list only those addresses
	 * connect, and with the host default at drop and no list it is kept open, so a mistake cannot lock out SSH. 0 turns
	 * all of this off, and SSH is then treated like any other port.
	 */
	sshPort: number;
	/** Addresses and networks that may open SSH connections. Empty means anyone. Needs an agent of 1.2.0 or newer. */
	sshAllow: string[];
	/** New SSH connections a minute from one address, then they are dropped. 0 is no limit. Needs an agent of 1.2.0 or newer. */
	sshRate: number;
}

/** Private and link-local networks, what most people mean by "my local network". */
export const LOCAL_NETWORKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10"];

/** Limits offered for new SSH connections a minute from one address. */
export const SSH_RATES = [0, 5, 10, 20, 30, 60];

export const MAX_SSH_ALLOW = 50;

export const TABLE = "rabbithop";

export const RULES_EXAMPLE = `# action protocol ports [from source] [to host|containers] [# note]
allow tcp 22 from 10.0.0.0/8 to host        # SSH from the LAN
deny tcp 5432 to containers                 # keep the database private
allow tcp 80,443 to containers
`;

function ipv4(value: string): boolean {
	const parts = value.split(".");
	return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function ipv6(value: string): boolean {
	if (!/^[0-9a-fA-F:]+$/.test(value) || !value.includes(":")) return false;
	const halves = value.split("::");
	if (halves.length > 2) return false;
	const groups = halves.flatMap((h) => (h === "" ? [] : h.split(":")));
	if (!groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return false;
	return halves.length === 2 ? groups.length < 8 : groups.length === 8;
}

function v4Bits(address: string): bigint {
	return address.split(".").reduce((n, part) => (n << 8n) | BigInt(Number(part)), 0n);
}

function v6Bits(address: string): bigint | null {
	let text = address.toLowerCase();
	// An IPv4 tail, as in ::ffff:192.0.2.1, becomes two groups.
	const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
	if (tail) {
		if (!ipv4(tail[2]!)) return null;
		const n = v4Bits(tail[2]!);
		text = `${tail[1]}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
	}
	if (!ipv6(text)) return null;
	const [head, rest] = text.split("::") as [string, string | undefined];
	const left = head ? head.split(":") : [];
	const right = rest ? rest.split(":") : [];
	const groups = rest === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
	return groups.reduce((n, g) => (n << 16n) | BigInt(Number.parseInt(g, 16)), 0n);
}

/**
 * Is this address inside a source of the rules, a plain address or a network? An IPv4 address seen as IPv6, such as
 * ::ffff:192.0.2.1 in an SSH session, counts as the IPv4 address.
 */
export function addressIn(address: string, source: string): boolean {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	const plain = mapped ? mapped[1]! : address;
	const [net, prefixText] = source.split("/");
	const v6 = net!.includes(":");
	if (plain.includes(":") !== v6) return false;
	if (v6) {
		const a = v6Bits(plain);
		const b = v6Bits(net!);
		if (a === null || b === null) return false;
		const prefix = BigInt(prefixText === undefined ? 128 : Number(prefixText));
		return a >> (128n - prefix) === b >> (128n - prefix);
	}
	if (!ipv4(plain) || !ipv4(net!)) return false;
	const prefix = BigInt(prefixText === undefined ? 32 : Number(prefixText));
	return v4Bits(plain) >> (32n - prefix) === v4Bits(net!) >> (32n - prefix);
}

/** Reads the SSH allow list: addresses and networks separated by commas, spaces or lines. */
export function parseSshAllow(text: string): { list: string[]; errors: string[] } {
	const list: string[] = [];
	const errors: string[] = [];
	for (const word of text.split(/[\s,]+/).filter((w) => w.length > 0)) {
		const source = checkSource(word);
		if (!source) errors.push(`"${word.slice(0, 60)}" is not an address or network like 192.168.1.0/24.`);
		else if (!list.includes(source)) list.push(source);
	}
	if (list.length > MAX_SSH_ALLOW) errors.push(`List at most ${MAX_SSH_ALLOW} addresses or networks for SSH.`);
	return { list, errors };
}

/** Does the SSH section decide who reaches the SSH port, so rules for that port never apply? */
export function sshDecides(policy: Pick<FirewallPolicy, "sshPort" | "sshAllow" | "hostDefault">): boolean {
	return policy.sshPort > 0 && ((policy.sshAllow ?? []).length > 0 || policy.hostDefault === "drop");
}

/** Rules for the SSH port that the SSH section overrides, as warnings for the page. */
export function sshWarnings(policy: FirewallPolicy): string[] {
	if (!sshDecides(policy)) return [];
	return policy.rules
		.filter((r) => r.scope === "host" && covers(r, policy.sshPort, "tcp"))
		.map((r) => `Line ${r.line} is about port ${policy.sshPort}, which the SSH settings decide, so it does nothing there.`);
}

/**
 * Would new SSH connections from this address be dropped? Used to warn about people logged in now, whose open
 * sessions stay but who could not log in again.
 */
export function sshBlocks(policy: FirewallPolicy, address: string, port = policy.sshPort || 22): boolean {
	const allow = policy.sshAllow ?? [];
	if (policy.sshPort > 0 && allow.length > 0) return !allow.some((s) => addressIn(address, s));
	if (sshDecides(policy)) return false;
	for (const r of policy.rules) {
		if (r.scope !== "host" || !covers(r, port, "tcp")) continue;
		if (r.source !== null && !addressIn(address, r.source)) continue;
		return r.action === "deny";
	}
	return policy.hostDefault === "drop";
}

/** What happens to the SSH port, read like a sentence. */
export function sshVerdict(policy: FirewallPolicy): { text: string; open: "all" | "some" | "none" } | null {
	if (policy.sshPort === 0) return null;
	const allow = policy.sshAllow ?? [];
	const rate = policy.sshRate > 0 ? `, at most ${policy.sshRate} new connections a minute from one address` : "";
	if (allow.length > 0) return { text: `allowed from ${allow.join(", ")} only${rate}`, open: "some" };
	if (policy.hostDefault === "drop") return { text: `kept open for SSH${rate}`, open: "all" };
	if (rate) return { text: `open${rate}`, open: "all" };
	return null;
}

export function family(source: string | null): 4 | 6 | null {
	if (source === null) return null;
	return source.includes(":") ? 6 : 4;
}

/** A plain address or a network in CIDR notation, IPv4 or IPv6. */
export function checkSource(value: string): string | null {
	const [address, prefix, ...rest] = value.split("/");
	if (rest.length > 0 || !address) return null;
	const v6 = address.includes(":");
	if (v6 ? !ipv6(address) : !ipv4(address)) return null;
	if (prefix !== undefined) {
		if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (v6 ? 128 : 32)) return null;
		return `${address.toLowerCase()}/${Number(prefix)}`;
	}
	return address.toLowerCase();
}

export function parsePorts(text: string): [number, number][] | null {
	const out: [number, number][] = [];
	for (const part of text.split(",")) {
		const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part);
		if (!m) return null;
		const from = Number(m[1]);
		const to = m[2] ? Number(m[2]) : from;
		if (from < 1 || to > 65535 || from > to) return null;
		out.push([from, to]);
	}
	return out.length > 0 && out.length <= 15 ? out : null;
}

export interface ParseResult {
	rules: FirewallRule[];
	errors: { line: number; message: string }[];
}

/** Reads rules written one per line: action, protocol, ports, then optionally "from" a source and "to" host or containers. */
export function parseRules(text: string): ParseResult {
	const rules: FirewallRule[] = [];
	const errors: { line: number; message: string }[] = [];
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	if (lines.length > 500) return { rules, errors: [{ line: 501, message: "Keep it to 500 lines." }] };
	lines.forEach((raw, i) => {
		const line = i + 1;
		const hash = raw.indexOf("#");
		const comment =
			hash === -1
				? null
				: raw
						.slice(hash + 1)
						.trim()
						.slice(0, 120) || null;
		const words = (hash === -1 ? raw : raw.slice(0, hash))
			.trim()
			.toLowerCase()
			.split(/\s+/)
			.filter((w) => w);
		if (words.length === 0) return;
		const fail = (message: string) => errors.push({ line, message: `Line ${line}: ${message}` });
		const [action, protocol, ports, ...rest] = words;
		if (action !== "allow" && action !== "deny") return fail(`start with allow or deny, not "${action}".`);
		if (protocol !== "tcp" && protocol !== "udp" && protocol !== "any") return fail("the second word is tcp, udp or any.");
		const parsedPorts = ports === undefined ? null : parsePorts(ports);
		if (!parsedPorts) return fail("give ports like 22, 80,443 or 8000-8100, up to 15 of them.");
		let source: string | null = null;
		let scope: FirewallScope = "containers";
		for (let k = 0; k < rest.length; k += 2) {
			const key = rest[k];
			const value = rest[k + 1];
			if (value === undefined) return fail(`"${key}" needs a value.`);
			if (key === "from") {
				if (value === "any" || value === "anywhere") source = null;
				else {
					source = checkSource(value);
					if (!source) return fail(`"${value}" is not an address or network like 10.0.0.0/8.`);
				}
			} else if (key === "to") {
				if (value === "host") scope = "host";
				else if (value === "containers" || value === "container") scope = "containers";
				else return fail('"to" is followed by host or containers.');
			} else return fail(`"${key}" is not understood. Use from and to.`);
		}
		rules.push({ action, protocol, ports: parsedPorts, source, scope, comment, line });
	});
	return { rules, errors };
}

export function formatPorts(ports: [number, number][]): string {
	return ports.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(",");
}

export function formatRule(r: FirewallRule): string {
	const words = [r.action, r.protocol, formatPorts(r.ports)];
	if (r.source) words.push("from", r.source);
	words.push("to", r.scope);
	return words.join(" ") + (r.comment ? `  # ${r.comment}` : "");
}

/** Does a rule cover this port and protocol? Used to tell people what a rule does to the ports they have. */
export function covers(r: FirewallRule, port: number, protocol: string): boolean {
	if (r.protocol !== "any" && r.protocol !== protocol) return false;
	return r.ports.some(([a, b]) => port >= a && port <= b);
}

function portSet(ports: [number, number][]): string {
	const list = ports.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`));
	return list.length === 1 ? list[0]! : `{ ${list.join(", ")} }`;
}

function sourceMatch(source: string | null): string {
	if (source === null) return "";
	return `${family(source) === 6 ? "ip6" : "ip"} saddr ${source}`;
}

/** Interfaces of container networks: Docker, Podman and CNI bridges. */
const CONTAINER_IFACES = ["docker*", "br-*", "podman*", "cni-*"];

/**
 * The input for `nft -f` that replaces the table this program owns, in one
 * transaction, and nothing else. Each table sees every packet and a drop in any
 * table is final, so these rules hold whatever Docker, Podman, ufw or firewalld
 * do in their own tables. Container rules look at the port a connection was
 * made to before it was translated, and only at translated (published)
 * connections, so traffic between containers is never touched.
 */
export function renderRules(policy: FirewallPolicy): string {
	const input: string[] = ['iifname "lo" accept', "ct state established,related accept", "meta l4proto { icmp, ipv6-icmp } accept"];
	const forward: string[] = ["ct state established,related accept"];
	const sets: string[] = [];
	const ssh = policy.sshPort;
	const allow = ssh > 0 ? (policy.sshAllow ?? []) : [];
	const rate = ssh > 0 ? (policy.sshRate ?? 0) : 0;
	// Only the packet that opens a connection is judged. Where nothing tracked connections before this table, an open
	// session looks new at its next packet; letting it on keeps it connected, and no one gets in without a SYN.
	const opening = "tcp flags & (fin | syn | rst | ack) == syn";
	if (rate > 0) {
		// One meter per address that forgets it after two quiet minutes.
		for (const [v, type] of [
			["4", "ipv4_addr"],
			["6", "ipv6_addr"],
		] as const) {
			sets.push(`set ssh_rate${v} { type ${type}; size 65535; flags dynamic,timeout; timeout 2m; }`);
			const addr = v === "4" ? "ip saddr" : "ip6 saddr";
			input.push(
				`tcp dport ${ssh} ${opening} meta nfproto ipv${v} update @ssh_rate${v} { ${addr} limit rate over ${rate}/minute burst ${rate} packets } counter drop comment "ssh rate"`,
			);
		}
	}
	if (allow.length > 0) {
		const v4 = allow.filter((a) => family(a) === 4);
		const v6 = allow.filter((a) => family(a) === 6);
		const set = (list: string[]) => (list.length === 1 ? list[0]! : `{ ${list.join(", ")} }`);
		if (v4.length > 0) input.push(`tcp dport ${ssh} ip saddr ${set(v4)} counter accept comment "ssh allowed"`);
		if (v6.length > 0) input.push(`tcp dport ${ssh} ip6 saddr ${set(v6)} counter accept comment "ssh allowed"`);
		input.push(`tcp dport ${ssh} ${opening} counter drop comment "ssh others"`);
		input.push(`tcp dport ${ssh} accept comment "ssh sessions"`);
	} else if (policy.hostDefault === "drop" && ssh > 0) input.push(`tcp dport ${ssh} counter accept comment "keep ssh"`);
	for (const r of policy.rules) {
		const verdict = r.action === "allow" ? "accept" : "drop";
		const note = `comment "line ${r.line}"`;
		const ports = portSet(r.ports);
		const proto = r.protocol === "any" ? "{ tcp, udp }" : r.protocol;
		const src = sourceMatch(r.source);
		if (r.scope === "host") {
			const match = r.protocol === "any" ? `meta l4proto ${proto} th dport ${ports}` : `${r.protocol} dport ${ports}`;
			input.push([match, src, "counter", verdict, note].filter((p) => p).join(" "));
		} else {
			forward.push([`meta l4proto ${proto} ct original proto-dst ${ports} ct status dnat`, src, "counter", verdict, note].filter((p) => p).join(" "));
		}
	}
	if (policy.hostDefault === "drop") {
		for (const name of CONTAINER_IFACES) input.push(`iifname "${name}" accept`);
		input.push('counter drop comment "default"');
	}
	if (policy.containerDefault === "drop") forward.push('ct state new ct status dnat counter drop comment "default"');
	const chain = (name: string, hook: string, rules: string[]) =>
		[`\tchain ${name} {`, `\t\ttype filter hook ${hook} priority filter; policy accept;`, ...rules.map((r) => `\t\t${r}`), "\t}"].join("\n");
	return [
		`table inet ${TABLE} {}`,
		`delete table inet ${TABLE}`,
		`table inet ${TABLE} {`,
		...sets.map((s) => `\t${s}`),
		chain("input", "input", input),
		chain("forward", "forward", forward),
		"}",
		"",
	].join("\n");
}

/** Removes the table, also when it does not exist. */
export const REMOVE_TABLE = `table inet ${TABLE} {}\ndelete table inet ${TABLE}\n`;

export function checkPolicy(input: { rules: string; hostDefault: string; containerDefault: string; sshPort: string; sshAllow?: string; sshRate?: string }): {
	policy?: FirewallPolicy;
	errors: string[];
} {
	const parsed = parseRules(input.rules);
	const errors = parsed.errors.map((e) => e.message);
	const ssh = input.sshPort.trim() === "" ? 22 : Number(input.sshPort);
	if (!Number.isInteger(ssh) || ssh < 0 || ssh > 65535) errors.push("The SSH port is a number from 1 to 65535, or 0.");
	const allow = parseSshAllow(input.sshAllow ?? "");
	errors.push(...allow.errors);
	const rate = (input.sshRate ?? "").trim() === "" ? 0 : Number(input.sshRate);
	if (!Number.isInteger(rate) || rate < 0 || rate > 600) errors.push("The SSH limit is a number of new connections a minute, from 1 to 600, or none.");
	if (ssh === 0 && (allow.list.length > 0 || rate > 0)) errors.push("Give the SSH port to limit who can connect or how often.");
	if (errors.length > 0) return { errors };
	return {
		errors,
		policy: {
			rules: parsed.rules,
			hostDefault: input.hostDefault === "drop" ? "drop" : "accept",
			containerDefault: input.containerDefault === "drop" ? "drop" : "accept",
			sshPort: ssh,
			sshAllow: allow.list,
			sshRate: rate,
		},
	};
}
