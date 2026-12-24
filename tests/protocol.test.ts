import { expect, test } from "bun:test";
import { parseAgentMessage, parseBrowserMessage, parseControllerMessage } from "../src/shared/protocol.ts";

test("agent messages need a known type and the right fields", () => {
	expect(parseAgentMessage('{"type":"ping"}')).toEqual({ type: "ping" });
	expect(parseAgentMessage('{"type":"res","id":1,"ok":false,"error":"x"}')).not.toBeNull();
	expect(parseAgentMessage('{"type":"res","id":"1","ok":true}')).toBeNull();
	expect(parseAgentMessage('{"type":"snapshot","snapshot":{}}')).toBeNull();
	expect(parseAgentMessage('{"type":"req"}')).toBeNull();
	expect(parseAgentMessage("not json")).toBeNull();
	expect(parseAgentMessage("[]")).toBeNull();
});

test("controller messages", () => {
	expect(parseControllerMessage('{"type":"req","id":3,"method":"snapshot.refresh","params":{}}')).not.toBeNull();
	expect(parseControllerMessage('{"type":"req","id":3}')).toBeNull();
	expect(parseControllerMessage('{"type":"hello"}')).toBeNull();
});

test("browser messages are bounded", () => {
	expect(parseBrowserMessage('{"type":"watch","topics":["hosts","host:1"]}')).not.toBeNull();
	expect(parseBrowserMessage('{"type":"auth","csrf":"abcdefghijklmnopqrstuvwxyz012345"}')).not.toBeNull();
	expect(parseBrowserMessage(JSON.stringify({ type: "watch", topics: Array(501).fill("hosts") }))).toBeNull();
	expect(parseBrowserMessage(JSON.stringify({ type: "watch", topics: Array(500).fill("hosts") }))).not.toBeNull();
	expect(parseBrowserMessage('{"type":"logs.open","host":"1","container":"x","tail":5}')).toBeNull();
	const window = { type: "logs.window", host: 1, container: "x", since: 1_700_000_000, until: 1_700_000_300, limit: 500 };
	expect(parseBrowserMessage(JSON.stringify(window))).toEqual(window as never);
	expect(parseBrowserMessage(JSON.stringify({ ...window, until: window.since }))).toBeNull();
	expect(parseBrowserMessage(JSON.stringify({ ...window, since: 1.5 }))).toBeNull();
	expect(parseBrowserMessage(JSON.stringify({ ...window, limit: 5001 }))).toBeNull();
	expect(parseBrowserMessage(JSON.stringify({ ...window, limit: 0 }))).toBeNull();
	expect(parseBrowserMessage(JSON.stringify({ ...window, since: window.until - 401 * 86_400 }))).toBeNull();
});
