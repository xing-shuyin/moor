import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteDatabaseAt } from "../../infra/db/database.js";
import { EventBus } from "../../infra/events.js";
import { missedTriggerDue, SchedulesService, type ScheduleServiceDeps } from "./service.js";

const cleanups: Array<() => void | Promise<void>> = [];
function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "moor-sched-test-"));
}

const closers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const fn of closers.splice(0).reverse()) await fn();
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("missedTriggerDue", () => {
	const base = {
		cron: "0 9 * * *",
		timezone: "UTC",
		missedRunGraceMinutes: 30,
	};

	it("returns null when grace is 0", () => {
		expect(missedTriggerDue({ ...base, missedRunGraceMinutes: 0, now: Date.UTC(2026, 0, 5, 9, 5) })).toBeNull();
	});

	it("returns the missed fire time inside the grace window", () => {
		expect(missedTriggerDue({ ...base, now: Date.UTC(2026, 0, 5, 9, 20) })).toBe(Date.UTC(2026, 0, 5, 9, 0));
	});

	it("rejects triggers older than the grace window or already run", () => {
		expect(missedTriggerDue({ ...base, now: Date.UTC(2026, 0, 5, 9, 31) })).toBeNull();
		expect(
			missedTriggerDue({ ...base, lastRunAt: Date.UTC(2026, 0, 5, 9, 0) + 5_000, now: Date.UTC(2026, 0, 5, 9, 10) }),
		).toBeNull();
	});

	it("respects schedule timezone and rejects invalid cron", () => {
		const now = Date.UTC(2026, 0, 5, 1, 10);
		expect(missedTriggerDue({ cron: "0 9 * * *", timezone: "Asia/Shanghai", missedRunGraceMinutes: 30, now })).toBe(
			Date.UTC(2026, 0, 5, 1, 0),
		);
		expect(missedTriggerDue({ cron: "not a cron", missedRunGraceMinutes: 30, now })).toBeNull();
	});
});

function makeService(overrides: Partial<ScheduleServiceDeps> = {}) {
	const dir = tempDir();
	const db = createSqliteDatabaseAt(join(dir, "test.db"));
	const now = Date.now();
	const insertConv = db.prepare("INSERT INTO transcripts(id, kind, schema_version, session_id, created_at, updated_at) VALUES (?, 'conversation', 1, ?, ?, ?)");
	const insertRow = db.prepare("INSERT INTO conversations(id, title, workspace_id, created_at, updated_at) VALUES (?, 'test', 'ws-1', ?, ?)");
	insertConv.run("conv-1", "sess-1", now, now);
	insertRow.run("conv-1", now, now);
	cleanups.push(() => {
		try { db.close(); } catch { /* already closed */ }
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
	});
	const events = new EventBus();
	const runTurn = vi.fn(async () => ({ reply: "done", error: null }));
	const deps = {
		dataDir: dir,
		db,
		events,
		workspaces: { getRecord: async () => ({ id: "ws-1" }), list: () => [{ id: "ws-1" }] },
		conversations: { create: async () => ({ id: "conv-1" }), require: async () => ({ id: "conv-1" }) },
		chat: { runTurn },
		...overrides,
	} as unknown as ScheduleServiceDeps;
	const service = new SchedulesService(deps);
	closers.push(() => service.shutdown());
	return { db, service, runTurn };
}

describe("SchedulesService catch-up and overlap", () => {
	it("persists missedRunGraceMinutes across create/update/reload", async () => {
		const { db, service } = makeService();
		const created = await service.create({
			name: "日报", cron: "0 9 * * *", timezone: "UTC", prompt: "hi", workspaceId: "ws-1", missedRunGraceMinutes: 30,
		});
		expect(created.missedRunGraceMinutes).toBe(30);
		const updated = await service.update(created.id, { missedRunGraceMinutes: 0 });
		expect(updated.missedRunGraceMinutes).toBe(0);
		const list = await service.list();
		expect(list.find((s) => s.id === created.id)?.missedRunGraceMinutes).toBe(0);
	});

	it("catchUpMissed triggers runNow for a missed window and not when lastRunAt is recent", async () => {
		const { service, runTurn } = makeService();
		const now = Date.now();
		// A schedule firing every minute always has a missed fire within a 2-minute grace window.
		await service.create({
			name: "每分钟", cron: "* * * * *", timezone: "UTC", prompt: "hi", workspaceId: "ws-1", missedRunGraceMinutes: 2, enabled: true,
		});
		const spy = vi.spyOn(service, "runNow");
		service.catchUpMissed(now);
		expect(spy).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(1));

		// lastRunAt now covers the most recent minute fire -> second catchUpMissed must be a no-op
		const schedules = await service.list();
		expect(schedules[0].lastRunAt).toBeTypeOf("number");
		service.catchUpMissed(now);
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("skips overlapping runNow calls with status skipped", async () => {
		let release: (() => void) | undefined;
		const runTurn = vi.fn(() => new Promise<{ reply: string; error: null }>((resolve) => {
			release = () => resolve({ reply: "done", error: null });
		}));
		const { service } = makeService({ chat: { runTurn } } as unknown as Partial<ScheduleServiceDeps>);
		const s = await service.create({ name: "重叠", cron: "0 9 * * *", timezone: "UTC", prompt: "hi", workspaceId: "ws-1" });
		const first = await service.runNow(s.id);
		expect(first.status).toBe("running");
		const second = await service.runNow(s.id);
		expect(second.status).toBe("skipped");
		expect(second.error).toContain("in progress");
		release?.();
		await vi.waitFor(async () => {
			const runs = await service.listRuns(s.id);
			expect(runs.find((r) => r.id === first.id)?.status).toBe("ok");
		});
		expect(runTurn).toHaveBeenCalledTimes(1);
	});
});
