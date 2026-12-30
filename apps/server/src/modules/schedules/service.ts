import { Cron } from "croner";
import type { Schedule, ScheduleInput, ScheduleRun, ScheduleRunStatus, ThinkingLevel } from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";
import { badRequest, describeError, notFound } from "../../infra/errors.js";
import type { EventBus } from "../../infra/events.js";
import type { ChatRuntime } from "../chat/index.js";
import type { ConversationsService } from "../conversations/index.js";
import type { WorkspaceService } from "../workspaces/index.js";

export interface ScheduleServiceDeps {
	readonly dataDir: string;
	readonly db: AppDatabase;
	readonly conversations: ConversationsService;
	readonly workspaces: WorkspaceService;
	readonly chat: ChatRuntime;
	readonly events: EventBus;
}

const MAX_RUNS = 300;

function validateCron(cron: string, timezone: string | null): void {
	try {
		const probe = new Cron(cron, { paused: true, ...(timezone ? { timezone } : {}) });
		probe.stop();
	} catch (error) {
		throw badRequest(`Invalid cron expression or timezone: ${describeError(error)}`);
	}
}

const MAX_GRACE_MINUTES = 24 * 60;

function normalizeGraceMinutes(v: unknown): number {
	if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 0;
	return Math.min(MAX_GRACE_MINUTES, Math.floor(v));
}

/** Most recent cron fire time if it falls within `missedRunGraceMinutes` and hasn't been run yet; null otherwise. */
export function missedTriggerDue(input: {
	cron: string;
	timezone?: string | null;
	lastRunAt?: number;
	missedRunGraceMinutes?: number;
	now: number;
}): number | null {
	const grace = normalizeGraceMinutes(input.missedRunGraceMinutes);
	if (grace <= 0) return null;
	try {
		const probe = new Cron(input.cron, {
			paused: true,
			...(input.timezone ? { timezone: input.timezone } : {}),
		});
		try {
			const previous = probe.previousRuns(1, new Date(input.now))[0];
			if (!previous) return null;
			const prevAt = previous.getTime();
			if (prevAt > input.now || input.now - prevAt > grace * 60_000) return null;
			if (input.lastRunAt != null && prevAt <= input.lastRunAt) return null;
			return prevAt;
		} finally {
			probe.stop();
		}
	} catch {
		return null;
	}
}

function rowToSchedule(row: Record<string, unknown>): Schedule {
	return {
		id: String(row.id),
		name: String(row.name ?? ""),
		cron: String(row.cron ?? ""),
		timezone: typeof row.timezone === "string" && row.timezone ? row.timezone : null,
		prompt: String(row.prompt ?? ""),
		workspaceId: String(row.workspace_id ?? ""),
		model: typeof row.model === "string" && row.model ? row.model : null,
		thinkingLevel: typeof row.thinking_level === "string" ? (row.thinking_level as ThinkingLevel) : null,
		reuseConversation: Number(row.reuse_conversation ?? 0) !== 0,
		missedRunGraceMinutes: Math.max(0, Number(row.missed_run_grace_minutes ?? 0) || 0),
		...(typeof row.conversation_id === "string" && row.conversation_id ? { conversationId: row.conversation_id } : {}),
		enabled: Number(row.enabled ?? 1) !== 0,
		createdAt: Number(row.created_at ?? 0),
		updatedAt: Number(row.updated_at ?? 0),
		...(row.last_run_at !== null && row.last_run_at !== undefined ? { lastRunAt: Number(row.last_run_at) } : {}),
		...(typeof row.last_status === "string" && row.last_status ? { lastStatus: row.last_status as ScheduleRunStatus } : {}),
		...(row.next_run_at !== null && row.next_run_at !== undefined ? { nextRunAt: Number(row.next_run_at) } : {}),
	};
}

function rowToScheduleRun(row: Record<string, unknown>): ScheduleRun {
	return {
		id: String(row.id),
		scheduleId: String(row.schedule_id ?? ""),
		status: String(row.status ?? "ok") as ScheduleRunStatus,
		...(typeof row.conversation_id === "string" && row.conversation_id ? { conversationId: row.conversation_id } : {}),
		startedAt: Number(row.started_at ?? 0),
		...(row.finished_at !== null && row.finished_at !== undefined ? { finishedAt: Number(row.finished_at) } : {}),
		...(typeof row.error === "string" && row.error ? { error: row.error } : {}),
	};
}

/** Scheduled tasks: persisted definitions + croner jobs that start an ordinary chat turn. */
export class SchedulesService {
	private readonly db: AppDatabase;
	private readonly schedules: {
		read(): Promise<Schedule[]>;
		write(list: Schedule[]): Promise<void>;
		update(fn: (list: Schedule[]) => Schedule[]): Promise<Schedule[]>;
	};
	private readonly runs: {
		read(): Promise<ScheduleRun[]>;
		write(list: ScheduleRun[]): Promise<void>;
		update(fn: (list: ScheduleRun[]) => ScheduleRun[]): Promise<ScheduleRun[]>;
	};
	private readonly jobs = new Map<string, Cron>();
	private readonly running = new Set<string>();

	constructor(private readonly deps: ScheduleServiceDeps) {
		this.db = deps.db;
		this.schedules = this.collection<Schedule>(
			() => this.readSchedules(),
			(list) => this.writeSchedules(list),
		);
		this.runs = this.collection<ScheduleRun>(
			() => this.readRuns(),
			(list) => this.writeRuns(list),
		);
	}

	private collection<T>(
		read: () => T[],
		write: (list: T[]) => void,
	) {
		return {
			read: async (): Promise<T[]> => read(),
			write: async (list: T[]): Promise<void> => {
				this.db.transaction(() => write(list));
			},
			update: async (fn: (list: T[]) => T[]): Promise<T[]> => {
				let next: T[] = [];
				this.db.transaction(() => {
					next = fn(read());
					write(next);
				});
				return next;
			},
		};
	}

	private readSchedules(): Schedule[] {
		const rows = this.db.prepare("SELECT * FROM schedules ORDER BY created_at ASC, rowid ASC").all() as Array<Record<string, unknown>>;
		return rows.map(rowToSchedule);
	}

	private readSchedulesSync(): Schedule[] {
		return this.readSchedules();
	}

	private writeSchedules(list: Schedule[]): void {
		const upsert = this.db.prepare(
			`INSERT INTO schedules(id, name, cron, timezone, prompt, workspace_id, model, thinking_level, reuse_conversation, conversation_id, missed_run_grace_minutes, enabled, created_at, updated_at, last_run_at, last_status, next_run_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET name=excluded.name, cron=excluded.cron, timezone=excluded.timezone, prompt=excluded.prompt,
			   workspace_id=excluded.workspace_id, model=excluded.model, thinking_level=excluded.thinking_level,
			   reuse_conversation=excluded.reuse_conversation, conversation_id=excluded.conversation_id, missed_run_grace_minutes=excluded.missed_run_grace_minutes, enabled=excluded.enabled,
			   updated_at=excluded.updated_at, last_run_at=excluded.last_run_at, last_status=excluded.last_status, next_run_at=excluded.next_run_at`,
		);
		const keep = new Set(list.map((s) => s.id));
		for (const s of list) {
			upsert.run(
				s.id,
				s.name,
				s.cron,
				s.timezone ?? null,
				s.prompt,
				s.workspaceId,
				s.model ?? null,
				s.thinkingLevel ?? null,
				s.reuseConversation ? 1 : 0,
				s.conversationId ?? null,
				normalizeGraceMinutes(s.missedRunGraceMinutes),
				s.enabled ? 1 : 0,
				s.createdAt,
				s.updatedAt,
				s.lastRunAt ?? null,
				s.lastStatus ?? null,
				s.nextRunAt ?? null,
			);
		}
		const existing = this.db.prepare("SELECT id FROM schedules").all() as Array<{ id: string }>;
		for (const row of existing) if (!keep.has(String(row.id))) this.db.prepare("DELETE FROM schedules WHERE id = ?").run(row.id);
	}

	private readRuns(): ScheduleRun[] {
		const rows = this.db.prepare("SELECT * FROM schedule_runs ORDER BY started_at ASC, rowid ASC").all() as Array<Record<string, unknown>>;
		return rows.map(rowToScheduleRun);
	}

	private writeRuns(list: ScheduleRun[]): void {
		const upsert = this.db.prepare(
			`INSERT INTO schedule_runs(id, schedule_id, status, conversation_id, started_at, finished_at, error)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET status=excluded.status, conversation_id=excluded.conversation_id,
			   finished_at=excluded.finished_at, error=excluded.error`,
		);
		const keep = new Set(list.map((r) => r.id));
		for (const r of list) {
			const scheduleExists = Boolean(this.db.prepare("SELECT 1 AS ok FROM schedules WHERE id = ?").get(r.scheduleId));
			if (!scheduleExists) continue;
			upsert.run(r.id, r.scheduleId, r.status, r.conversationId ?? null, r.startedAt, r.finishedAt ?? null, r.error ?? null);
		}
		const existing = this.db.prepare("SELECT id FROM schedule_runs").all() as Array<{ id: string }>;
		for (const row of existing) if (!keep.has(String(row.id))) this.db.prepare("DELETE FROM schedule_runs WHERE id = ?").run(row.id);
	}

	async init(): Promise<void> {
		const list = await this.schedules.read();
		for (const schedule of list) this.arm(schedule);
		// Runs left in "running" from a previous process can never finish.
		const stale = await this.runs.read();
		if (stale.some((r) => r.status === "running")) {
			await this.runs.write(
				stale.map((r) =>
					r.status === "running" ? { ...r, status: "error" as const, finishedAt: Date.now(), error: "Interrupted by server restart" } : r,
				),
			);
		}
		this.catchUpMissed();
	}

	/** On startup, run schedules whose latest trigger fell inside their configured catch-up grace window. */
	catchUpMissed(now = Date.now()): void {
		for (const schedule of this.readSchedulesSync()) {
			if (!schedule.enabled) continue;
			const due = missedTriggerDue({
				cron: schedule.cron,
				timezone: schedule.timezone,
				lastRunAt: schedule.lastRunAt,
				missedRunGraceMinutes: schedule.missedRunGraceMinutes,
				now,
			});
			if (due != null) void this.runNow(schedule.id).catch(() => {});
		}
	}

	async list(): Promise<Schedule[]> {
		const list = await this.schedules.read();
		return list.map((item) => ({
			...item,
			thinkingLevel: item.thinkingLevel ?? null,
			reuseConversation: item.reuseConversation ?? false,
			...(this.nextRunAt(item.id) ? { nextRunAt: this.nextRunAt(item.id)! } : {}),
		}));
	}

	async create(input: ScheduleInput): Promise<Schedule> {
		await this.deps.workspaces.getRecord(input.workspaceId);
		validateCron(input.cron, input.timezone ?? null);
		const now = Date.now();
		const schedule: Schedule = {
			id: newId("sch"),
			name: input.name,
			cron: input.cron,
			timezone: input.timezone ?? null,
			prompt: input.prompt,
			workspaceId: input.workspaceId,
			model: input.model ?? null,
			thinkingLevel: input.thinkingLevel ?? null,
			reuseConversation: input.reuseConversation ?? false,
			missedRunGraceMinutes: normalizeGraceMinutes(input.missedRunGraceMinutes),
			enabled: input.enabled ?? true,
			createdAt: now,
			updatedAt: now,
		};
		await this.schedules.update((list) => [...list, schedule]);
		this.arm(schedule);
		this.changed();
		return schedule;
	}

	async update(id: string, patch: Partial<ScheduleInput>): Promise<Schedule> {
		const current = await this.require(id);
		const next: Schedule = {
			...current,
			...(patch.name !== undefined ? { name: patch.name } : {}),
			...(patch.cron !== undefined ? { cron: patch.cron } : {}),
			...(patch.timezone !== undefined ? { timezone: patch.timezone ?? null } : {}),
			...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
			...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
			...(patch.model !== undefined ? { model: patch.model ?? null } : {}),
			...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel ?? null } : {}),
			...(patch.reuseConversation !== undefined ? { reuseConversation: patch.reuseConversation } : {}),
			...(patch.missedRunGraceMinutes !== undefined
				? { missedRunGraceMinutes: normalizeGraceMinutes(patch.missedRunGraceMinutes) }
				: {}),
			...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
			updatedAt: Date.now(),
		};
		const workspaceChanged = patch.workspaceId !== undefined && patch.workspaceId !== current.workspaceId;
		if (workspaceChanged) {
			// A reused conversation belongs to the old workspace; start fresh in the new workspace.
			delete next.conversationId;
			await this.deps.workspaces.getRecord(next.workspaceId);
		}
		validateCron(next.cron, next.timezone);
		await this.schedules.update((list) => list.map((item) => (item.id === id ? next : item)));
		this.arm(next);
		this.changed();
		return next;
	}

	async remove(id: string): Promise<void> {
		await this.require(id);
		this.disarm(id);
		await this.schedules.update((list) => list.filter((item) => item.id !== id));
		await this.runs.update((list) => list.filter((run) => run.scheduleId !== id));
		this.changed();
	}

	/** Trigger a schedule immediately (or from cron). Returns the run record; execution continues in background. */
	async runNow(id: string): Promise<ScheduleRun> {
		const schedule = await this.require(id);
		if (this.running.has(id)) {
			const skipped: ScheduleRun = {
				id: newId("run"),
				scheduleId: id,
				status: "skipped",
				startedAt: Date.now(),
				finishedAt: Date.now(),
				error: "Previous run is still in progress",
			};
			await this.appendRun(skipped);
			return skipped;
		}
		const run: ScheduleRun = { id: newId("run"), scheduleId: id, status: "running", startedAt: Date.now() };
		this.running.add(id);
		await this.appendRun(run);
		this.changed();
		void this.execute(schedule, run).catch(() => {});
		return run;
	}

	async listRuns(scheduleId: string | undefined, limit = 30): Promise<ScheduleRun[]> {
		const runs = await this.runs.read();
		const filtered = scheduleId ? runs.filter((r) => r.scheduleId === scheduleId) : runs;
		return filtered.slice(-Math.max(1, Math.min(limit, 200))).reverse();
	}

	async shutdown(): Promise<void> {
		for (const job of this.jobs.values()) job.stop();
		this.jobs.clear();
	}

	/** Reuse the schedule's persistent conversation when enabled (creating it on first use / if deleted). */
	private async resolveConversation(schedule: Schedule) {
		if (schedule.reuseConversation && schedule.conversationId) {
			try {
				const existing = await this.deps.conversations.require(schedule.conversationId);
				if (existing.kind !== "acp" && existing.workspaceId === schedule.workspaceId) return existing;
			} catch {
				// Deleted conversation → fall through and create a fresh persistent one.
			}
		}
		const conversation = await this.deps.conversations.create({
			title: `[定时] ${schedule.name}`.slice(0, 120),
			workspaceId: schedule.workspaceId,
			model: schedule.model,
			scheduleId: schedule.id,
		});
		if (schedule.reuseConversation) {
			await this.schedules
				.update((list) =>
					list.map((item) =>
						item.id === schedule.id ? { ...item, conversationId: conversation.id, updatedAt: Date.now() } : item,
					),
				)
				.catch(() => {});
		}
		return conversation;
	}

	private async execute(schedule: Schedule, run: ScheduleRun): Promise<void> {
		let status: ScheduleRunStatus = "ok";
		let error: string | undefined;
		let conversationId: string | undefined;
		try {
			const conversation = await this.resolveConversation(schedule);
			conversationId = conversation.id;
			await this.updateRun(run.id, { conversationId });
			const outcome = await this.deps.chat.runTurn(conversation.id, {
				text: schedule.prompt,
				...(schedule.model ? { model: schedule.model } : {}),
				...(schedule.thinkingLevel ? { thinkingLevel: schedule.thinkingLevel } : {}),
			});
			if (outcome.error) {
				status = "error";
				error = outcome.error;
			}
		} catch (err) {
			status = "error";
			error = describeError(err);
		} finally {
			this.running.delete(schedule.id);
			const finishedAt = Date.now();
			await this.updateRun(run.id, { status, finishedAt, ...(error ? { error } : {}), ...(conversationId ? { conversationId } : {}) });
			await this.schedules
				.update((list) =>
					list.map((item) =>
						item.id === schedule.id ? { ...item, lastRunAt: finishedAt, lastStatus: status, updatedAt: Date.now() } : item,
					),
				)
				.catch(() => {});
			this.changed();
		}
	}

	private arm(schedule: Schedule): void {
		this.disarm(schedule.id);
		if (!schedule.enabled) return;
		try {
			const job = new Cron(
				schedule.cron,
				{ ...(schedule.timezone ? { timezone: schedule.timezone } : {}), protect: true, name: `schedule:${schedule.id}` },
				() => {
					void this.runNow(schedule.id).catch(() => {});
				},
			);
			this.jobs.set(schedule.id, job);
		} catch {
			// Invalid persisted cron expressions are ignored until the user fixes them.
		}
	}

	private disarm(id: string): void {
		const job = this.jobs.get(id);
		if (job) {
			job.stop();
			this.jobs.delete(id);
		}
	}

	private nextRunAt(id: string): number | undefined {
		const next = this.jobs.get(id)?.nextRun();
		return next ? next.getTime() : undefined;
	}

	private async require(id: string): Promise<Schedule> {
		const found = (await this.schedules.read()).find((s) => s.id === id);
		if (!found) throw notFound("Schedule");
		return found;
	}

	private async appendRun(run: ScheduleRun): Promise<void> {
		await this.runs.update((list) => [...list, run].slice(-MAX_RUNS));
	}

	private async updateRun(id: string, patch: Partial<ScheduleRun>): Promise<void> {
		await this.runs.update((list) => list.map((run) => (run.id === id ? { ...run, ...patch } : run)));
	}

	private changed(): void {
		this.deps.events.publish({ channel: "schedules", type: "changed" });
	}
}
