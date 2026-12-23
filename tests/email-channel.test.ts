import { afterAll, describe, expect, test } from "bun:test";
import { deliver, parseChannel, type Notice } from "../src/controller/alerts/channels.ts";

/** Just enough SMTP to take one message: what the sender said is kept for the test to check. */
function fakeSmtp() {
	const received: { from: string; to: string[]; data: string }[] = [];
	let current = { from: "", to: [] as string[], data: "" };
	const server = Bun.listen<{ buffer: string; inData: boolean }>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				socket.data = { buffer: "", inData: false };
				socket.write("220 fake ESMTP\r\n");
			},
			data(socket, chunk) {
				socket.data.buffer += chunk.toString();
				for (;;) {
					if (socket.data.inData) {
						const end = socket.data.buffer.indexOf("\r\n.\r\n");
						if (end === -1) return;
						current.data = socket.data.buffer.slice(0, end);
						socket.data.buffer = socket.data.buffer.slice(end + 5);
						socket.data.inData = false;
						received.push(current);
						current = { from: "", to: [], data: "" };
						socket.write("250 queued\r\n");
						continue;
					}
					const nl = socket.data.buffer.indexOf("\r\n");
					if (nl === -1) return;
					const line = socket.data.buffer.slice(0, nl);
					socket.data.buffer = socket.data.buffer.slice(nl + 2);
					const verb = line.slice(0, 4).toUpperCase();
					if (verb === "EHLO" || verb === "HELO") socket.write("250-fake\r\n250 8BITMIME\r\n");
					else if (verb === "MAIL") {
						current.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
						socket.write("250 ok\r\n");
					} else if (verb === "RCPT") {
						current.to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
						socket.write("250 ok\r\n");
					} else if (verb === "DATA") {
						socket.data.inData = true;
						socket.write("354 go on\r\n");
					} else if (verb === "QUIT") {
						socket.write("221 bye\r\n");
						socket.end();
						return;
					} else socket.write("250 ok\r\n");
				}
			},
		},
	});
	return { server, received };
}

const notice: Notice = {
	kind: "test",
	severity: "warning",
	title: "Disk almost full",
	detail: "/srv is 95% full",
	link: null,
	rule: "disk_full",
	host: "nas",
	at: new Date().toISOString(),
};

describe("alerts by email", () => {
	const smtp = fakeSmtp();
	afterAll(() => smtp.server.stop(true));

	test("a notice reaches every recipient, from the sender the channel names", async () => {
		const form = new FormData();
		for (const [k, v] of Object.entries({
			name: "Mail",
			kind: "email",
			smtp_host: "127.0.0.1",
			smtp_port: String(smtp.server.port),
			security: "none",
			smtp_user: "",
			from: "alerts@example.com",
			to: "ops@example.com, oncall@example.org",
		}))
			form.set(k, v);
		const parsed = parseChannel(form, null);
		expect(parsed.error).toBeUndefined();
		await deliver(parsed.config!, notice);
		expect(smtp.received).toHaveLength(1);
		const [mail] = smtp.received;
		expect(mail!.from).toBe("alerts@example.com");
		expect(mail!.to).toEqual(["ops@example.com", "oncall@example.org"]);
		expect(mail!.data).toContain("Disk almost full");
		expect(mail!.data).toContain("/srv is 95% full");
	});

	test("the form takes only plain addresses, which every mailer reads the same", () => {
		const form = (from: string, to: string) => {
			const f = new FormData();
			for (const [k, v] of Object.entries({ name: "Mail", kind: "email", smtp_host: "smtp.example.com", smtp_port: "587", from, to })) f.set(k, v);
			return parseChannel(f, null);
		};
		expect(form("Alerts <alerts@example.com>", "ops@example.com").error).toBeDefined();
		expect(form("alerts@example.com", "Ops <ops@example.com>").error).toBeDefined();
		expect(form("alerts@exa mple.com", "ops@example.com").error).toBeDefined();
		expect(form("alerts@example.com", "ops@example.com").error).toBeUndefined();
	});
});
