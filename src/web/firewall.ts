import { checkSource, formatPorts, LOCAL_NETWORKS, parsePorts, parseRules, type FirewallRule } from "../shared/firewall.ts";

/**
 * The Firewall tab's rules as a list of rows with menus, for people who would rather not write rule lines. The rows
 * write the same text into the rules field the server reads, so the text stays the one source of truth, older
 * agents see nothing new, and "Edit as text" shows exactly what is sent. Without scripts the plain text field works.
 */

type Protocol = "tcp" | "udp" | "any";
type Scope = "host" | "containers";

interface Detected {
	label: string;
	port: number;
	protocol: "tcp" | "udp";
	scope: Scope;
}

interface Service {
	id: string;
	label: string;
	protocol: Protocol;
	ports: string;
	scope?: Scope;
}

/** Common services by name. A rule whose protocol and ports match one shows it in the menu. */
export const SERVICES: Service[] = [
	{ id: "web", label: "Websites", protocol: "tcp", ports: "80,443" },
	{ id: "http", label: "HTTP", protocol: "tcp", ports: "80" },
	{ id: "https", label: "HTTPS", protocol: "tcp", ports: "443" },
	{ id: "ssh", label: "SSH", protocol: "tcp", ports: "22", scope: "host" },
	{ id: "dns", label: "DNS", protocol: "any", ports: "53" },
	{ id: "smb", label: "Windows file sharing (SMB)", protocol: "tcp", ports: "445", scope: "host" },
	{ id: "nfs", label: "NFS", protocol: "any", ports: "111,2049", scope: "host" },
	{ id: "mail", label: "Mail (SMTP, submission, IMAP)", protocol: "tcp", ports: "25,465,587,993" },
	{ id: "wireguard", label: "WireGuard VPN", protocol: "udp", ports: "51820" },
	{ id: "plex", label: "Plex", protocol: "tcp", ports: "32400" },
	{ id: "minecraft", label: "Minecraft", protocol: "tcp", ports: "25565" },
	{ id: "postgres", label: "PostgreSQL", protocol: "tcp", ports: "5432" },
	{ id: "mysql", label: "MySQL or MariaDB", protocol: "tcp", ports: "3306" },
	{ id: "redis", label: "Redis", protocol: "tcp", ports: "6379" },
];

export interface Row {
	action: "allow" | "deny";
	protocol: Protocol;
	ports: string;
	from: "anyone" | "local" | "custom";
	sources: string;
	scope: Scope;
	note: string;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Rows from rule text. Lines that differ only in their source, one after another, become one row with several
 * sources, which is how a row with more than one source is written. Null when the text cannot be shown as rows.
 */
export function rowsFromText(text: string): { rows: Row[] } | { problem: string } {
	const parsed = parseRules(text);
	if (parsed.errors.length > 0) return { problem: parsed.errors[0]!.message };
	if (text.split(/\r?\n/).some((line) => line.trim().startsWith("#"))) return { problem: "Some lines hold only a note, which the list cannot show." };
	const rows: Row[] = [];
	let last: { rule: FirewallRule; sources: string[] } | null = null;
	const flush = () => {
		if (!last) return;
		const { rule, sources } = last;
		rows.push({
			action: rule.action,
			protocol: rule.protocol,
			ports: formatPorts(rule.ports),
			from: sources.length === 0 ? "anyone" : sameSet(sources, LOCAL_NETWORKS) ? "local" : "custom",
			sources: sources.length > 0 && !sameSet(sources, LOCAL_NETWORKS) ? sources.join(", ") : "",
			scope: rule.scope,
			note: rule.comment ?? "",
		});
		last = null;
	};
	for (const rule of parsed.rules) {
		const joins =
			last !== null &&
			rule.source !== null &&
			last.sources.length > 0 &&
			last.rule.action === rule.action &&
			last.rule.protocol === rule.protocol &&
			formatPorts(last.rule.ports) === formatPorts(rule.ports) &&
			last.rule.scope === rule.scope &&
			(last.rule.comment ?? "") === (rule.comment ?? "");
		if (joins) {
			last!.sources.push(rule.source!);
			continue;
		}
		flush();
		last = { rule, sources: rule.source ? [rule.source] : [] };
	}
	flush();
	return { rows };
}

function sourcesOf(row: Row): string[] {
	if (row.from === "anyone") return [];
	if (row.from === "local") return LOCAL_NETWORKS;
	return row.sources.split(/[\s,]+/).filter((s) => s.length > 0);
}

/** The rule lines of the rows, one per source. */
export function textFromRows(rows: Row[]): string {
	const lines: string[] = [];
	for (const row of rows) {
		const note = row.note.replace(/[\r\n]+/g, " ").trim();
		const sources = sourcesOf(row);
		for (const source of sources.length > 0 ? sources : [null]) {
			const words = [row.action, row.protocol, row.ports.replace(/\s+/g, "") || "?"];
			if (source) words.push("from", source);
			words.push("to", row.scope);
			lines.push(words.join(" ") + (note ? `  # ${note}` : ""));
		}
	}
	return lines.map((l) => l + "\n").join("");
}

/** What is wrong with a row, to show under it before anything is sent. */
export function rowProblem(row: Row): string | null {
	if (!parsePorts(row.ports.replace(/\s+/g, ""))) return "Give ports like 8080, 80,443 or 8000-8100, up to 15 of them.";
	if (row.from === "custom") {
		const sources = sourcesOf(row);
		if (sources.length === 0) return "List at least one address or network, or pick Anyone.";
		const bad = sources.find((s) => !checkSource(s));
		if (bad) return `"${bad}" is not an address or network like 192.168.1.0/24.`;
		if (sources.length > 50) return "List at most 50 addresses or networks in one rule.";
	}
	return null;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Partial<HTMLElementTagNameMap[K]> = {},
	...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children);
	return node;
}

function select<T extends string>(label: string, options: [T, string][], value: T): HTMLSelectElement {
	const node = el("select");
	node.setAttribute("aria-label", label);
	for (const [v, text] of options) node.append(el("option", { value: v, textContent: text, selected: v === value }));
	return node;
}

function serviceValue(row: Row, detected: Detected[]): string {
	const ports = parsePorts(row.ports.replace(/\s+/g, ""));
	const normal = ports ? formatPorts(ports) : row.ports;
	const found = detected.find((d) => d.protocol === row.protocol && String(d.port) === normal && d.scope === row.scope);
	if (found) return `det:${found.protocol}:${found.port}:${found.scope}`;
	const service = SERVICES.find((s) => s.protocol === row.protocol && s.ports === normal);
	return service ? `svc:${service.id}` : "custom";
}

export function firewallEditor(): void {
	const host = document.querySelector<HTMLElement>("[data-fw-editor]");
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea[data-fw-rules]");
	const toggle = document.querySelector<HTMLButtonElement>("[data-fw-mode]");
	sshPanel();
	if (!host || !textarea || !toggle) return;
	let detected: Detected[] = [];
	try {
		detected = JSON.parse(host.dataset.fwPorts ?? "[]") as Detected[];
	} catch {}
	const help = document.querySelector<HTMLElement>("[data-fw-text-help]");
	let rows: Row[] = [];
	let listMode = false;

	const write = () => {
		textarea.value = textFromRows(rows);
	};

	const render = () => {
		host.replaceChildren();
		if (rows.length === 0) host.append(el("p", { className: "muted small", textContent: "No rules yet. Traffic follows the two settings below." }));
		else host.append(head());
		rows.forEach((row, index) => host.append(rowNode(row, index)));
		host.append(
			el(
				"div",
				{ className: "actions" },
				button("Add rule", "button small", () => {
					rows.push({ action: "allow", protocol: "tcp", ports: "80,443", from: "anyone", sources: "", scope: "containers", note: "" });
					write();
					render();
					host.querySelectorAll<HTMLSelectElement>(".fw-row:not(.fw-head)")[rows.length - 1]?.querySelector("select")?.focus();
				}),
			),
		);
	};

	const head = () => {
		const node = el(
			"div",
			{ className: "fw-row fw-head" },
			...["Action", "Service or port", "From", "To", "Note", ""].map((t) => el("span", { textContent: t })),
		);
		node.setAttribute("aria-hidden", "true");
		return node;
	};

	const button = (text: string, className: string, onClick: () => void, label?: string) => {
		const node = el("button", { type: "button", className, textContent: text });
		if (label) node.setAttribute("aria-label", label);
		node.addEventListener("click", onClick);
		return node;
	};

	const rowNode = (row: Row, index: number): HTMLElement => {
		const node = el("div", { className: "fw-row" });
		const problem = el("p", { className: "fw-row-problem small" });
		const check = () => {
			const text = rowProblem(row);
			problem.textContent = text ?? "";
			problem.hidden = text === null;
			node.classList.toggle("fw-row-bad", text !== null);
		};
		const changed = () => {
			write();
			check();
		};

		const action = select(
			"Action",
			[
				["allow", "Allow"],
				["deny", "Block"],
			],
			row.action,
		);
		action.addEventListener("change", () => {
			row.action = action.value as Row["action"];
			changed();
		});

		const service = el("select");
		service.setAttribute("aria-label", "Service or port");
		if (detected.length > 0) {
			const group = el("optgroup", { label: "On this host now" });
			for (const d of detected)
				group.append(
					el("option", {
						value: `det:${d.protocol}:${d.port}:${d.scope}`,
						textContent: `${d.port}/${d.protocol} | ${d.label}${d.scope === "containers" ? " (container)" : ""}`,
					}),
				);
			service.append(group);
		}
		const common = el("optgroup", { label: "Common services" });
		for (const s of SERVICES) common.append(el("option", { value: `svc:${s.id}`, textContent: `${s.label} | ${s.ports}` }));
		service.append(common, el("option", { value: "custom", textContent: "Other ports…" }));
		service.value = serviceValue(row, detected);
		const protocol = select(
			"Protocol",
			[
				["tcp", "TCP"],
				["udp", "UDP"],
				["any", "TCP and UDP"],
			],
			row.protocol,
		);
		const ports = el("input", { value: row.ports, placeholder: "8080 or 8000-8100", spellcheck: false, autocomplete: "off" });
		ports.setAttribute("aria-label", "Ports");
		const custom = el("div", { className: "fw-custom" }, protocol, ports);
		custom.hidden = service.value !== "custom";
		service.addEventListener("change", () => {
			const value = service.value;
			custom.hidden = value !== "custom";
			if (value.startsWith("det:")) {
				const [, proto, port, scope] = value.split(":");
				row.protocol = proto as Protocol;
				row.ports = port!;
				row.scope = scope as Scope;
			} else if (value.startsWith("svc:")) {
				const s = SERVICES.find((x) => `svc:${x.id}` === value)!;
				row.protocol = s.protocol;
				row.ports = s.ports;
				if (s.scope) row.scope = s.scope;
			} else ports.focus();
			protocol.value = row.protocol;
			ports.value = row.ports;
			to.value = row.scope;
			changed();
		});
		protocol.addEventListener("change", () => {
			row.protocol = protocol.value as Protocol;
			changed();
		});
		ports.addEventListener("input", () => {
			row.ports = ports.value;
			changed();
		});

		const from = select(
			"From",
			[
				["anyone", "Anyone"],
				["local", "Local networks"],
				["custom", "These addresses…"],
			],
			row.from,
		);
		const sources = el("input", {
			value: row.from === "custom" ? row.sources : "",
			placeholder: "192.168.1.0/24, 203.0.113.7",
			spellcheck: false,
			autocomplete: "off",
		});
		sources.setAttribute("aria-label", "Addresses and networks");
		sources.hidden = row.from !== "custom";
		from.title = LOCAL_NETWORKS.join(", ");
		from.addEventListener("change", () => {
			row.from = from.value as Row["from"];
			sources.hidden = row.from !== "custom";
			if (row.from === "custom") sources.focus();
			changed();
		});
		sources.addEventListener("input", () => {
			row.sources = sources.value;
			changed();
		});

		const to = select(
			"To",
			[
				["containers", "Containers"],
				["host", "This host"],
			],
			row.scope,
		);
		to.title = "Containers: a port Docker or Podman publishes. This host: a program running on the host itself, like SSH or Samba.";
		to.addEventListener("change", () => {
			row.scope = to.value as Scope;
			changed();
		});

		const note = el("input", { value: row.note, placeholder: "What it is for", maxLength: 120, autocomplete: "off" });
		note.setAttribute("aria-label", "Note");
		note.addEventListener("input", () => {
			row.note = note.value;
			write();
		});

		const move = (by: number) => {
			const target = index + by;
			if (target < 0 || target >= rows.length) return;
			[rows[index], rows[target]] = [rows[target]!, rows[index]!];
			write();
			render();
			host
				.querySelectorAll<HTMLElement>(".fw-row:not(.fw-head)")
				[target]?.querySelector<HTMLButtonElement>(by < 0 ? "[data-up]" : "[data-down]")
				?.focus();
		};
		const up = button("↑", "button small icon", () => move(-1), "Move up");
		up.dataset.up = "";
		up.disabled = index === 0;
		const down = button("↓", "button small icon", () => move(1), "Move down");
		down.dataset.down = "";
		down.disabled = index === rows.length - 1;
		const remove = button("Remove", "button small", () => {
			rows.splice(index, 1);
			write();
			render();
		});

		node.append(
			action,
			el("div", { className: "fw-cell" }, service, custom),
			el("div", { className: "fw-cell" }, from, sources),
			to,
			note,
			el("div", { className: "fw-buttons" }, up, down, remove),
			problem,
		);
		check();
		return node;
	};

	const showList = (): boolean => {
		const result = rowsFromText(textarea.value);
		if ("problem" in result) {
			listMode = false;
			return false;
		}
		rows = result.rows;
		listMode = true;
		render();
		return true;
	};

	const apply = () => {
		host.hidden = !listMode;
		textarea.hidden = listMode;
		if (help) help.hidden = listMode;
		toggle.textContent = listMode ? "Edit as text" : "Edit as list";
		toggle.hidden = false;
	};

	toggle.addEventListener("click", () => {
		if (listMode) {
			listMode = false;
			apply();
			textarea.focus();
			return;
		}
		const result = rowsFromText(textarea.value);
		if ("problem" in result) {
			const notes = result.problem.startsWith("Some lines hold only a note");
			if (!notes) {
				alert(`The text cannot be shown as a list yet. ${result.problem}`);
				return;
			}
			if (!confirm("Lines that hold only a note are left out of the list. Switch anyway?")) return;
			textarea.value = textarea.value
				.split(/\r?\n/)
				.filter((line) => !line.trim().startsWith("#"))
				.join("\n");
		}
		showList();
		apply();
	});

	showList();
	apply();
}

/** Shows the SSH allow list only when it is used, and fills it from the buttons. */
function sshPanel(): void {
	const panel = document.querySelector<HTMLElement>("[data-fw-ssh]");
	if (!panel) return;
	const who = panel.querySelector<HTMLSelectElement>("[data-fw-ssh-who]");
	const list = panel.querySelector<HTMLElement>("[data-fw-ssh-list]");
	const allow = panel.querySelector<HTMLTextAreaElement>('textarea[name="ssh_allow"]');
	if (!who || !list || !allow) return;
	const update = () => {
		list.hidden = who.value !== "only";
	};
	who.addEventListener("change", () => {
		update();
		if (who.value === "only") allow.focus();
	});
	for (const button of panel.querySelectorAll<HTMLButtonElement>("[data-fw-add-local]")) {
		button.addEventListener("click", () => {
			const have = allow.value.split(/[\s,]+/).filter((s) => s.length > 0);
			const add = (button.dataset.fwAddLocal ?? "").split(/[\s,]+/).filter((s) => s.length > 0 && !have.includes(s));
			allow.value = [...have, ...add].join(", ");
		});
	}
	update();
}
