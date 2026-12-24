import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPolicy, renderRules } from "../src/shared/firewall.ts";

/**
 * The rendered rules on a real kernel: a server and a client network namespace joined by a virtual cable, the rules
 * loaded with nft in the server's, and real TCP connections to port 22. Runs without root in a user namespace, and
 * is skipped where those are not allowed or nft is missing.
 */

function available(): boolean {
	try {
		const r = Bun.spawnSync(["unshare", "-rn", "sh", "-c", "nft list ruleset && ip link show lo && command -v nsenter"], { stderr: "pipe", stdout: "pipe" });
		return r.exitCode === 0;
	} catch {
		return false;
	}
}

const work = mkdtempSync(join(tmpdir(), "dm-fw-kernel-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const LISTENER = `
import { createServer } from "node:net";
createServer((s) => s.on("data", (d) => s.write(d))).listen({ host: "::", port: 22, ipv6Only: false }, () => console.error("listening"));
`;

/** Opens connections one after another and prints which got through; with "hold", keeps the first open across a rule change. */
const CLIENT = `
import { createConnection } from "node:net";
import { existsSync, writeFileSync } from "node:fs";
const [host, countText, mode, dir] = process.argv.slice(2);
const attempt = () => new Promise((resolve) => {
	const s = createConnection({ host, port: 22 });
	const t = setTimeout(() => { s.destroy(); resolve(false); }, 700);
	s.on("connect", () => { clearTimeout(t); s.destroy(); resolve(true); });
	s.on("error", () => { clearTimeout(t); resolve(false); });
});
if (mode === "hold") {
	const s = createConnection({ host, port: 22 });
	await new Promise((r) => s.on("connect", r));
	writeFileSync(dir + "/ready", "");
	while (!existsSync(dir + "/go")) await new Promise((r) => setTimeout(r, 20));
	const echoed = await new Promise((resolve) => {
		const t = setTimeout(() => resolve(false), 1500);
		s.on("data", (d) => { clearTimeout(t); resolve(String(d) === "still here"); });
		s.write("still here");
	});
	console.log(JSON.stringify({ held: echoed, fresh: await attempt() }));
	process.exit(0);
}
const out = [];
for (let i = 0; i < Number(countText); i++) out.push(await attempt());
console.log(JSON.stringify(out));
process.exit(0);
`;

writeFileSync(join(work, "listener.mjs"), LISTENER);
writeFileSync(join(work, "client.mjs"), CLIENT);

/** Runs the client against a server behind these rules and returns what it printed. */
function run(name: string, policy: Parameters<typeof checkPolicy>[0], client: { host: string; count?: number; hold?: boolean; tracked?: boolean }): unknown {
	const checked = checkPolicy(policy);
	if (!checked.policy) throw new Error(checked.errors.join(" "));
	const dir = join(work, name);
	Bun.spawnSync(["mkdir", "-p", dir]);
	writeFileSync(join(dir, "rules.nft"), renderRules(checked.policy));
	const bun = process.execPath;
	const enter = `nsenter -t $CPID -n --preserve-credentials`;
	const apply = `nft -f ${dir}/rules.nft`;
	const script = `set -e
ip link set lo up
${client.tracked ? `nft add table inet other && nft add chain inet other c '{ type filter hook input priority 10; }' && nft add rule inet other c ct state established accept` : ""}
unshare -n sleep 30 &
CPID=$!
sleep 0.2
ip link add veth0 type veth peer name veth1
ip link set veth1 netns $CPID
ip addr add 10.9.0.1/24 dev veth0
ip -6 addr add fd09::1/64 dev veth0 nodad
ip link set veth0 up
${enter} sh -c 'ip link set lo up; ip addr add 10.9.0.2/24 dev veth1; ip -6 addr add fd09::2/64 dev veth1 nodad; ip link set veth1 up'
${bun} ${work}/listener.mjs 2>/dev/null &
LPID=$!
sleep 0.4
${
	client.hold
		? `${enter} ${bun} ${work}/client.mjs ${client.host} 1 hold ${dir} > ${dir}/out &
WAIT=$!
while [ ! -f ${dir}/ready ]; do sleep 0.05; done
${apply}
touch ${dir}/go
wait $WAIT
cat ${dir}/out`
		: `${apply}
${enter} ${bun} ${work}/client.mjs ${client.host} ${client.count ?? 1}`
}
kill $LPID $CPID 2>/dev/null || true
`;
	const r = Bun.spawnSync(["unshare", "-rn", "sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
	const text = r.stdout.toString().trim().split("\n").at(-1) ?? "";
	if (r.exitCode !== 0 || (!text.startsWith("[") && !text.startsWith("{")))
		throw new Error(`The namespace run failed: ${r.stderr.toString()}${r.stdout.toString()}`);
	return JSON.parse(text);
}

const base = { rules: "", hostDefault: "accept", containerDefault: "accept", sshPort: "22", sshAllow: "", sshRate: "0" };

describe.skipIf(!available())("SSH rules on a real kernel", () => {
	test("with no SSH settings and nothing blocked, SSH is reachable", () => {
		expect(run("open", base, { host: "10.9.0.1", count: 2 })).toEqual([true, true]);
	});

	test("an allow list lets in only the addresses on it, over IPv4 and IPv6", () => {
		expect(run("other-v4", { ...base, sshAllow: "192.168.0.0/16, fd99::/16" }, { host: "10.9.0.1" })).toEqual([false]);
		expect(run("other-v6", { ...base, sshAllow: "192.168.0.0/16, fd99::/16" }, { host: "fd09::1" })).toEqual([false]);
		expect(run("listed-v4", { ...base, sshAllow: "10.9.0.2, fd99::/16" }, { host: "10.9.0.1" })).toEqual([true]);
		expect(run("listed-v6", { ...base, sshAllow: "192.168.0.0/16, fd09::/64" }, { host: "fd09::1" })).toEqual([true]);
	});

	test("the allow list wins over a rule that would block SSH, and over blocking everything else", () => {
		const policy = { ...base, rules: "deny tcp 22 to host\n", hostDefault: "drop", sshAllow: "10.9.0.0/24" };
		expect(run("wins", policy, { host: "10.9.0.1" })).toEqual([true]);
	});

	test("blocking other traffic keeps SSH open when there is no list", () => {
		expect(run("kept", { ...base, hostDefault: "drop" }, { host: "10.9.0.1" })).toEqual([true]);
		expect(run("off", { ...base, hostDefault: "drop", sshPort: "0" }, { host: "10.9.0.1" })).toEqual([false]);
	});

	test("the limit lets a burst through, then drops new connections from that address", () => {
		const v4 = run("rate-v4", { ...base, sshRate: "5" }, { host: "10.9.0.1", count: 8 }) as boolean[];
		expect(v4.slice(0, 5)).toEqual([true, true, true, true, true]);
		expect(v4.slice(5)).toEqual([false, false, false]);
		const v6 = run("rate-v6", { ...base, sshRate: "5" }, { host: "fd09::1", count: 7 }) as boolean[];
		expect(v6.filter((ok) => ok)).toHaveLength(5);
	}, 20_000);

	test("a session that is open stays connected when new rules shut its address out", () => {
		const shut = { ...base, sshAllow: "192.168.0.0/16" };
		// Where Docker or another firewall already tracks connections, the session is a known one.
		expect(run("held-tracked", shut, { host: "10.9.0.1", hold: true, tracked: true })).toEqual({ held: true, fresh: false });
		// Where this table is the first to track them, the session is seen in the middle, and still goes on.
		expect(run("held", shut, { host: "10.9.0.1", hold: true })).toEqual({ held: true, fresh: false });
		expect(run("held-drop", { ...shut, hostDefault: "drop" }, { host: "10.9.0.1", hold: true })).toEqual({ held: true, fresh: false });
		expect(run("held-rate", { ...base, sshRate: "5" }, { host: "10.9.0.1", hold: true })).toEqual({ held: true, fresh: true });
	}, 30_000);
});
