import { describe, expect, it } from "vitest";
import { TerminalService, type TerminalClient } from "./service.js";
import type { TerminalServerMessage } from "@app/protocol";

interface FakePty {
	written: string[];
	killed: number;
	resizes: Array<[number, number]>;
	emit(data: string): void;
	exit(code: number): void;
}

function makeHarness() {
	const ptys: FakePty[] = [];
	const cwdByPty: string[] = [];
	const workspaces = {
		getRecord: async (id: string) => ({ id, path: `/projects/${id}`, kind: "local" }),
	} as any;
	const service = new TerminalService(workspaces, {
		openLocal: (cwd) => {
			let onData: (d: string) => void = () => {};
			let onExit: (c: number) => void = () => {};
			const fake: FakePty = {
				written: [],
				killed: 0,
				resizes: [],
				emit: (d) => onData(d),
				exit: (c) => onExit(c),
			};
			cwdByPty.push(cwd);
			ptys.push(fake);
			return {
				pid: 1000 + ptys.length,
				write: (d) => fake.written.push(d),
				resize: (c, r) => fake.resizes.push([c, r]),
				kill: () => { fake.killed += 1; },
				onData: (cb) => { onData = cb; },
				onExit: (cb) => { onExit = cb; },
			};
		},
	});

	const makeClient = (id: string) => {
		const inbox: TerminalServerMessage[] = [];
		const client: TerminalClient = { id, send: (m) => inbox.push(m) };
		return { id, client, inbox };
	};

	return { service, ptys, cwdByPty, makeClient };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("TerminalService independent sessions", () => {
	it("keeps sessions alive across client disconnect and project switches, replaying missed output", async () => {
		const { service, ptys, cwdByPty, makeClient } = makeHarness();
		const c1 = makeClient("c1");
		service.handleMessage(c1.client, { type: "terminal_open", terminalId: "t-a", workspaceId: "projA", cols: 80, rows: 24 });
		service.handleMessage(c1.client, { type: "terminal_open", terminalId: "t-b", workspaceId: "projB", cols: 80, rows: 24 });
		await tick();

		expect(ptys).toHaveLength(2);
		expect(cwdByPty).toEqual(["/projects/projA", "/projects/projB"]);
		expect(service.listSessions().map((s) => s.terminalId).sort()).toEqual(["t-a", "t-b"]);

		// Simulate WS disconnect / switching away from the sidebar.
		service.closeClient("c1");
		expect(ptys[0]!.killed).toBe(0);
		expect(ptys[1]!.killed).toBe(0);
		expect(service.listSessions()).toHaveLength(2);

		// PTY keeps producing output while nobody is attached.
		ptys[0]!.emit("hello-from-background\r\n");
		expect(c1.inbox.filter((m) => m.type === "data")).toHaveLength(0);

		// Reconnect from a new WS client and attach.
		const c2 = makeClient("c2");
		service.handleMessage(c2.client, { type: "terminal_attach", terminalId: "t-a", cols: 100, rows: 30 });
		const replay = c2.inbox.find((m) => m.type === "replay");
		expect(replay && "data" in replay && replay.data).toContain("hello-from-background");
		expect(c2.inbox.some((m) => m.type === "ready")).toBe(true);

		// Live output still flows after attach.
		c2.inbox.length = 0;
		ptys[0]!.emit("live-2");
		expect(c2.inbox.some((m) => m.type === "data" && m.data === "live-2")).toBe(true);

		// Only explicit terminal_close terminates the process.
		service.handleMessage(c2.client, { type: "terminal_close", terminalId: "t-a" });
		expect(ptys[0]!.killed).toBe(1);
		expect(service.listSessions().map((s) => s.terminalId)).toEqual(["t-b"]);
	});

	it("does not kill or respawn an existing terminal on duplicate terminal_open", async () => {
		const { service, ptys, makeClient } = makeHarness();
		const c1 = makeClient("c1");
		service.handleMessage(c1.client, { type: "terminal_open", terminalId: "t-1", workspaceId: "projA", cols: 80, rows: 24 });
		await tick();
		service.closeClient("c1");

		const c2 = makeClient("c2");
		service.handleMessage(c2.client, { type: "terminal_open", terminalId: "t-1", workspaceId: "projA", cols: 80, rows: 24 });
		await tick();
		expect(ptys).toHaveLength(1);
		expect(ptys[0]!.killed).toBe(0);
		expect(c2.inbox.some((m) => m.type === "ready")).toBe(true);
	});

	it("broadcasts session lifecycle and keeps exited buffer readable", async () => {
		const { service, ptys, makeClient } = makeHarness();
		const c1 = makeClient("c1");
		service.handleMessage(c1.client, { type: "terminal_list" });
		service.handleMessage(c1.client, { type: "terminal_open", terminalId: "t-exit", workspaceId: "projA", cols: 80, rows: 24 });
		await tick();
		ptys[0]!.emit("bye\r\n");
		ptys[0]!.exit(0);
		expect(service.listSessions()[0]?.running).toBe(false);

		const c2 = makeClient("c2");
		service.handleMessage(c2.client, { type: "terminal_attach", terminalId: "t-exit" });
		expect(c2.inbox.some((m) => m.type === "replay" && m.data.includes("bye"))).toBe(true);
		expect(c2.inbox.some((m) => m.type === "exit" && m.exitCode === 0)).toBe(true);
	});
});
