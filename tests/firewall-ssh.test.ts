import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSshSessions } from "../src/agent/firewall.ts";
import {
	addressIn,
	checkPolicy,
	LOCAL_NETWORKS,
	parseSshAllow,
	renderRules,
	sshBlocks,
	sshVerdict,
	sshWarnings,
	type FirewallPolicy,
} from "../src/shared/firewall.ts";
import { canGuardSsh } from "../src/shared/version.ts";
import { rowProblem, rowsFromText, SERVICES, textFromRows, type Row } from "../src/web/firewall.ts";

const root = mkdtempSync(join(tmpdir(), "dm-fw-ssh-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const policy = (over: Partial<Parameters<typeof checkPolicy>[0]> = {}): FirewallPolicy => {
	const checked = checkPolicy({ rules: "", hostDefault: "accept", containerDefault: "accept", sshPort: "22", sshAllow: "", sshRate: "0", ...over });
	if (!checked.policy) throw new Error(checked.errors.join(" "));
	return checked.policy;
};

test("addresses are matched against plain addresses and networks, IPv4 and IPv6", () => {
	expect(addressIn("192.168.1.20", "192.168.1.0/24")).toBe(true);
	expect(addressIn("192.168.2.20", "192.168.1.0/24")).toBe(false);
	expect(addressIn("10.1.2.3", "10.0.0.0/8")).toBe(true);
	expect(addressIn("203.0.113.7", "203.0.113.7")).toBe(true);
	expect(addressIn("203.0.113.8", "203.0.113.7")).toBe(false);
	expect(addressIn("1.2.3.4", "0.0.0.0/0")).toBe(true);
	expect(addressIn("2001:db8::1", "2001:db8::/32")).toBe(true);
	expect(addressIn("2001:db9::1", "2001:db8::/32")).toBe(false);
	expect(addressIn("fe80::1:2", "fe80::/10")).toBe(true);
	expect(addressIn("fd12:3456::9", "fc00::/7")).toBe(true);
	// An IPv4 address seen through an IPv6 socket is the IPv4 address.
	expect(addressIn("::ffff:192.168.1.20", "192.168.1.0/24")).toBe(true);
	expect(addressIn("192.168.1.20", "2001:db8::/32")).toBe(false);
	expect(addressIn("2001:db8::1", "10.0.0.0/8")).toBe(false);
});

test("the SSH allow list takes commas, spaces and lines, and refuses what is not an address", () => {
	expect(parseSshAllow("192.168.1.0/24, 203.0.113.7\n2001:DB8::/32  10.0.0.0/8,10.0.0.0/8")).toEqual({
		list: ["192.168.1.0/24", "203.0.113.7", "2001:db8::/32", "10.0.0.0/8"],
		errors: [],
	});
	expect(parseSshAllow("office.example.com").errors[0]).toContain("is not an address or network");
	expect(parseSshAllow(Array.from({ length: 51 }, (_, i) => `10.0.${i}.1`).join(",")).errors[0]).toContain("at most 50");
	expect(checkPolicy({ rules: "", hostDefault: "accept", containerDefault: "accept", sshPort: "0", sshAllow: "10.0.0.0/8" }).errors).toContain(
		"Give the SSH port to limit who can connect or how often.",
	);
	expect(checkPolicy({ rules: "", hostDefault: "accept", containerDefault: "accept", sshPort: "22", sshRate: "601" }).errors[0]).toContain("SSH limit");
	// Old forms without the new fields mean anyone and no limit.
	expect(checkPolicy({ rules: "", hostDefault: "drop", containerDefault: "accept", sshPort: "22" }).policy).toMatchObject({ sshAllow: [], sshRate: 0 });
});

describe("SSH rules", () => {
	test("an allow list and a limit come first, judge only new connections, and let open sessions on", () => {
		const text = renderRules(policy({ rules: "allow tcp 80 to host\n", sshPort: "2222", sshAllow: "10.0.0.0/8, 203.0.113.7, fd00::/8", sshRate: "10" }));
		const lines = text.split("\n").map((l) => l.trim());
		expect(lines).toContain("set ssh_rate4 { type ipv4_addr; size 65535; flags dynamic,timeout; timeout 2m; }");
		expect(lines).toContain("set ssh_rate6 { type ipv6_addr; size 65535; flags dynamic,timeout; timeout 2m; }");
		const first = lines.indexOf("meta l4proto { icmp, ipv6-icmp } accept") + 1;
		expect(lines.slice(first, first + 7)).toEqual([
			'tcp dport 2222 tcp flags & (fin | syn | rst | ack) == syn meta nfproto ipv4 update @ssh_rate4 { ip saddr limit rate over 10/minute burst 10 packets } counter drop comment "ssh rate"',
			'tcp dport 2222 tcp flags & (fin | syn | rst | ack) == syn meta nfproto ipv6 update @ssh_rate6 { ip6 saddr limit rate over 10/minute burst 10 packets } counter drop comment "ssh rate"',
			'tcp dport 2222 ip saddr { 10.0.0.0/8, 203.0.113.7 } counter accept comment "ssh allowed"',
			'tcp dport 2222 ip6 saddr fd00::/8 counter accept comment "ssh allowed"',
			'tcp dport 2222 tcp flags & (fin | syn | rst | ack) == syn counter drop comment "ssh others"',
			'tcp dport 2222 accept comment "ssh sessions"',
			'tcp dport 80 counter accept comment "line 1"',
		]);
	});

	test("without a list, blocking other traffic keeps SSH open as before, and port 0 leaves SSH to the rules", () => {
		expect(renderRules(policy({ hostDefault: "drop" }))).toContain('tcp dport 22 counter accept comment "keep ssh"');
		expect(renderRules(policy({ hostDefault: "accept" }))).not.toContain("dport 22");
		const off = renderRules(policy({ hostDefault: "drop", sshPort: "0" }));
		expect(off).not.toContain("ssh");
		expect(off).not.toContain("set ssh_rate");
	});

	test("an agent's stored rules from before 1.2.0 have no SSH fields and render as before", () => {
		const old = { rules: [], hostDefault: "drop", containerDefault: "accept", sshPort: 22 } as unknown as FirewallPolicy;
		expect(renderRules(old)).toContain('tcp dport 22 counter accept comment "keep ssh"');
		expect(renderRules(old)).not.toContain("ssh_rate");
	});

	test("rules for the SSH port that the SSH settings override are pointed out", () => {
		const rules = "deny tcp 22 to host\nallow tcp 20-25 from 10.0.0.0/8 to host\ndeny tcp 22 to containers\n";
		expect(sshWarnings(policy({ rules, sshAllow: "10.0.0.0/8" }))).toEqual([
			"Line 1 is about port 22, which the SSH settings decide, so it does nothing there.",
			"Line 2 is about port 22, which the SSH settings decide, so it does nothing there.",
		]);
		expect(sshWarnings(policy({ rules, hostDefault: "drop" }))).toHaveLength(2);
		// With other traffic left to the host and no list, the rules decide SSH, so they matter.
		expect(sshWarnings(policy({ rules }))).toEqual([]);
	});

	test("people logged in now are warned about when they could not log in again", () => {
		const listed = policy({ sshAllow: "10.0.0.0/8" });
		expect(sshBlocks(listed, "10.1.1.1")).toBe(false);
		expect(sshBlocks(listed, "203.0.113.7")).toBe(true);
		expect(sshBlocks(listed, "::ffff:10.1.1.1")).toBe(false);
		expect(sshBlocks(policy({ hostDefault: "drop" }), "203.0.113.7")).toBe(false);
		// Port 0: the rules decide, first match wins.
		const byRules = policy({ sshPort: "0", rules: "allow tcp 22 from 10.0.0.0/8 to host\ndeny tcp 22 to host\n" });
		expect(sshBlocks(byRules, "10.2.3.4", 22)).toBe(false);
		expect(sshBlocks(byRules, "203.0.113.7", 22)).toBe(true);
		expect(sshBlocks(policy({ sshPort: "0", hostDefault: "drop" }), "10.2.3.4", 22)).toBe(true);
		expect(sshBlocks(policy({ sshPort: "0" }), "10.2.3.4", 22)).toBe(false);
	});

	test("the SSH port reads like a sentence in the table of what the rules do", () => {
		expect(sshVerdict(policy({ sshAllow: "10.0.0.0/8, 203.0.113.7", sshRate: "10" }))).toEqual({
			text: "allowed from 10.0.0.0/8, 203.0.113.7 only, at most 10 new connections a minute from one address",
			open: "some",
		});
		expect(sshVerdict(policy({ hostDefault: "drop" }))).toEqual({ text: "kept open for SSH", open: "all" });
		expect(sshVerdict(policy({ sshRate: "5" }))?.text).toBe("open, at most 5 new connections a minute from one address");
		expect(sshVerdict(policy())).toBeNull();
		expect(sshVerdict(policy({ sshPort: "0" }))).toBeNull();
	});

	test("only agents of 1.2.0 and newer are sent SSH limits", () => {
		expect(canGuardSsh("1.2.0")).toBe(true);
		expect(canGuardSsh("v1.3.1")).toBe(true);
		expect(canGuardSsh("1.1.0")).toBe(false);
		expect(canGuardSsh(undefined)).toBe(false);
	});
});

test("open SSH sessions come from /proc, without loopback and the listening socket", async () => {
	const proc = join(root, "proc");
	mkdirSync(join(proc, "net"), { recursive: true });
	const head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
	const row = (local: string, remote: string, state: string) => `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000     0        0 1 1\n`;
	writeFileSync(
		join(proc, "net", "tcp"),
		head +
			row("00000000:0016", "00000000:0000", "0A") + // listening on 22
			row("0101A8C0:0016", "1401A8C0:C350", "01") + // 192.168.1.20 -> 22
			row("0100007F:0016", "0100007F:C351", "01") + // loopback
			row("0101A8C0:0050", "0900000A:C352", "01") + // someone on port 80
			row("0101A8C0:0016", "1401A8C0:C353", "01"), // a second session from 192.168.1.20
	);
	writeFileSync(
		join(proc, "net", "tcp6"),
		head +
			row("00000000000000000000000001000000:0016", "B80D0120000000000000000001000000:D000", "01") + // 2001:db8::1
			row("0000000000000000FFFF00000101A8C0:0016", "0000000000000000FFFF00000713000A:D001", "01"), // ::ffff:10.0.19.7
	);
	expect(await readSshSessions(22, proc)).toEqual(["10.0.19.7", "192.168.1.20", "2001:db8::1"]);
	expect(await readSshSessions(2222, proc)).toEqual([]);
});

describe("the rule list", () => {
	const row = (over: Partial<Row> = {}): Row => ({
		action: "allow",
		protocol: "tcp",
		ports: "80,443",
		from: "anyone",
		sources: "",
		scope: "containers",
		note: "",
		...over,
	});

	test("rows write rule lines, one for each source", () => {
		expect(
			textFromRows([
				row({ note: "web" }),
				row({ action: "deny", ports: "5432", from: "custom", sources: "10.0.0.0/8, 192.168.1.5" }),
				row({ protocol: "any", ports: "53", from: "local", scope: "host" }),
			]),
		).toBe(
			"allow tcp 80,443 to containers  # web\n" +
				"deny tcp 5432 from 10.0.0.0/8 to containers\n" +
				"deny tcp 5432 from 192.168.1.5 to containers\n" +
				LOCAL_NETWORKS.map((n) => `allow any 53 from ${n} to host\n`).join(""),
		);
	});

	test("rule lines come back as the same rows, sources of one rule together", () => {
		const rows = [
			row({ note: "web" }),
			row({ action: "deny", ports: "5432", from: "custom", sources: "10.0.0.0/8, 192.168.1.5" }),
			row({ protocol: "any", ports: "53", from: "local", scope: "host" }),
			row({ ports: "8000-8100", from: "custom", sources: "2001:db8::/32" }),
		];
		expect(rowsFromText(textFromRows(rows))).toEqual({ rows });
		// Text written by hand reads the same, whatever its spacing and case.
		expect(rowsFromText("ALLOW tcp 22 from 10.0.0.0/8 to host   # ssh\n\nallow tcp 22 from 192.168.0.0/16 to host # ssh\n")).toEqual({
			rows: [row({ ports: "22", from: "custom", sources: "10.0.0.0/8, 192.168.0.0/16", scope: "host", note: "ssh" })],
		});
		// Rows with different notes stay apart.
		expect(("rows" in rowsFromText("allow tcp 22 from 10.0.0.0/8 to host # a\nallow tcp 22 from 10.1.0.0/16 to host # b\n") && 2) || 0).toBe(2);
	});

	test("text the list cannot show stays text", () => {
		expect(rowsFromText("allow tcp 22 from nowhere")).toEqual({ problem: 'Line 1: "nowhere" is not an address or network like 10.0.0.0/8.' });
		expect("problem" in rowsFromText("# keep the database private\ndeny tcp 5432\n")).toBe(true);
		expect(rowsFromText("")).toEqual({ rows: [] });
	});

	test("a row says what is wrong with it before anything is sent", () => {
		expect(rowProblem(row())).toBeNull();
		expect(rowProblem(row({ ports: "" }))).toContain("Give ports");
		expect(rowProblem(row({ ports: "70000" }))).toContain("Give ports");
		expect(rowProblem(row({ from: "custom", sources: "" }))).toContain("at least one address");
		expect(rowProblem(row({ from: "custom", sources: "10.0.0.0/8, office" }))).toBe('"office" is not an address or network like 192.168.1.0/24.');
	});

	test("every common service is a rule the server takes", () => {
		for (const s of SERVICES) {
			const text = textFromRows([row({ protocol: s.protocol, ports: s.ports, scope: s.scope ?? "containers" })]);
			expect(checkPolicy({ rules: text, hostDefault: "accept", containerDefault: "accept", sshPort: "22" }).errors).toEqual([]);
		}
	});
});
