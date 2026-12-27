import { describe, expect, it } from "vitest";
import type { ExecOptions, ExecResult, ExecutionBackend } from "@app/engine";
import { BashAbortRegistry, MANUAL_BASH_ABORT_NOTE } from "./bash-abort.js";

function fakeBackend(run: (command: string, opts?: ExecOptions) => Promise<ExecResult>): ExecutionBackend {
	return {
		kind: "local",
		cwd: "/tmp",
		readFile: async () => "",
		writeFile: async () => {},
		listDir: async () => [],
		exec: run,
	};
}

describe("BashAbortRegistry", () => {
	it("cancels only the targeted bash call and returns a human-termination note for the AI", async () => {
		const registry = new BashAbortRegistry();
		const wrapped = registry.wrap(
			"conv1",
			fakeBackend((_cmd, opts) => new Promise((resolve) => {
				opts?.signal?.addEventListener("abort", () => {
					resolve({ exitCode: -1, stdout: "", stderr: "", timedOut: false, aborted: true });
				});
			})),
		);
		const turnController = new AbortController();

		const p1 = wrapped.exec("sleep 60", { callId: "c1", signal: turnController.signal });
		const p2 = wrapped.exec("sleep 60", { callId: "c2", signal: turnController.signal });
		expect(registry.listActive("conv1")).toEqual(["c1", "c2"]);

		expect(registry.cancel("conv1", "c1")).toBe(true);
		const r1 = await p1;
		expect(r1.aborted).toBe(true);
		expect(r1.abortNote).toBe(MANUAL_BASH_ABORT_NOTE);
		expect(r1.abortNote).toContain("用户");
		expect(r1.abortNote).toContain("不要自动重试");

		// 第二条命令和整轮 signal 都不受影响。
		expect(turnController.signal.aborted).toBe(false);
		expect(registry.listActive("conv1")).toEqual(["c2"]);
		expect(registry.cancel("conv1", "c1")).toBe(false);
		void p2;
	});

	it("does not attach manual-abort note when the whole turn is aborted", async () => {
		const registry = new BashAbortRegistry();
		const wrapped = registry.wrap(
			"conv1",
			fakeBackend((_cmd, opts) => new Promise((resolve) => {
				opts?.signal?.addEventListener("abort", () => {
					resolve({ exitCode: -1, stdout: "", stderr: "", timedOut: false, aborted: true });
				});
			})),
		);
		const turnController = new AbortController();
		const p = wrapped.exec("sleep 60", { callId: "c1", signal: turnController.signal });
		turnController.abort();
		const r = await p;
		expect(r.aborted).toBe(true);
		expect(r.abortNote).toBeUndefined();
	});
});
