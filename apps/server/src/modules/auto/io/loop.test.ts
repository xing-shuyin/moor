import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeAutoSettings } from "@app/protocol";
import type { AppDatabase } from "../../../infra/db/database.js";
import { openMemoryDatabase } from "../../../infra/db/index.js";
import { EventBus } from "../../../infra/events.js";
import type { MagpieService } from "../../magpie/index.js";
import type { SettingsService } from "../../settings/index.js";
import type { WorkspaceRecord, WorkspaceService } from "../../workspaces/index.js";
import { AutoService } from "../service.js";
import type { AutoLiveSnapshot, AutoSessionDriver, AutoSessionResult, AutoSessionRunInput } from "./sessions.js";
import { gitLog, gitStatusPorcelain } from "./shadow.js";

const BASELINE_IMPL = "export function add(a, b) {\n  return 0;\n}\n";
const SOLVED_IMPL = "export function add(a, b) {\n  return a + b;\n}\n";
const CHECK_SCRIPT =
	"import { add } from './impl.mjs';\nif (add(2, 3) === 5) {\n  console.log('CHECK_OK');\n} else {\n  process.exit(1);\n}\n";

type Script = (input: AutoSessionRunInput, index: number) => AutoSessionResult | Promise<AutoSessionResult>;

class ScriptedDriver implements AutoSessionDriver {
	readonly calls: AutoSessionRunInput[] = [];
	readonly steers: { runId: string; text: string }[] = [];
	readonly aborts: string[] = [];
	liveSnapshot?: (sessionId: string) => AutoLiveSnapshot | null;
	constructor(private readonly script: Script) {}
	async run(input: AutoSessionRunInput): Promise<AutoSessionResult> {
		const index = this.calls.length;
		this.calls.push(input);
		return await this.script(input, index);
	}
	steer(runId: string, text: string): boolean {
		this.steers.push({ runId, text });
		return false;
	}
	abort(runId: string): boolean {
		this.aborts.push(runId);
		return true;
	}
}

function okResult(text = ""): AutoSessionResult {
	return { ok: true, aborted: false, timedOut: false, finalText: text, messages: [], usage: { input: 100, output: 40 }, steps: 1 };
}

function met(summary = "阶段达成"): string {
	return JSON.stringify({ verdict: "met", concerns: [], outOfScope: [], summary });
}

function makeCharter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现 add 函数",
		constraints: ["不做与目标无关的改动"],
		checks: [
			{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
			{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
		],
		milestones: [{ id: "M1", title: "实现 add", brief: "让 check.mjs 通过并返回 a + b", checks: ["C1"], review: "auto" }],
		done: ["C1", "C2"],
		...overrides,
	};
}

const cleanupDirs: string[] = [];
const openDbs: AppDatabase[] = [];

afterEach(async () => {
	while (openDbs.length > 0) openDbs.pop()!.close();
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
	}
});

async function setup(
	script: Script,
	options: { files?: Record<string, string>; autoSettings?: Record<string, unknown> } = {},
): Promise<{
	service: AutoService;
	driver: ScriptedDriver;
	dataDir: string;
	sourceRoot: string;
	events: EventBus;
	startRun: (goal?: string) => Promise<string>;
}> {
	const dataDir = await mkdtemp(join(tmpdir(), "app-auto-data-"));
	const sourceRoot = await mkdtemp(join(tmpdir(), "app-auto-ws-"));
	cleanupDirs.push(dataDir, sourceRoot);
	await writeFile(join(sourceRoot, "impl.mjs"), BASELINE_IMPL, "utf8");
	await writeFile(join(sourceRoot, "check.mjs"), CHECK_SCRIPT, "utf8");
	for (const [name, content] of Object.entries(options.files ?? {})) {
		await writeFile(join(sourceRoot, name), content, "utf8");
	}
	const db = openMemoryDatabase();
	openDbs.push(db);
	const workspace = { id: "ws_1", name: "demo", kind: "local", path: sourceRoot, createdAt: 0 } as WorkspaceRecord;
	const workspaces = {
		getRecord: async (id: string) => {
			if (id !== workspace.id) throw new Error("workspace not found");
			return workspace;
		},
	} as unknown as WorkspaceService;
	const magpie = {
		ensureReady: async () => ({
			baseUrl: "http://fake.local",
			models: [
				{ id: "fake/model", provider: "fake", name: "Fake", contextWindow: 128_000, maxTokens: 8000, reasoning: false },
				{ id: "settings/executor", provider: "settings", name: "Settings Executor", contextWindow: 64_000, maxTokens: 4000, reasoning: false },
				{ id: "run/executor", provider: "run", name: "Run Executor", contextWindow: 64_000, maxTokens: 4000, reasoning: false },
				{ id: "charter/auditor", provider: "charter", name: "Charter Auditor", contextWindow: 64_000, maxTokens: 4000, reasoning: false },
			],
		}),
	} as unknown as MagpieService;
	const events = new EventBus();
	const driver = new ScriptedDriver(script);
	const settings = {
		get: async () => ({ auto: normalizeAutoSettings(options.autoSettings) }),
	} as unknown as SettingsService;
	const service = new AutoService({
		dataDir,
		db,
		settings,
		workspaces,
		magpie,
		events,
		sessions: driver,
	});
	const startRun = async (goal = "实现 add 函数"): Promise<string> => {
		const run = await service.createRun({ workspaceId: workspace.id, goal });
		await service.runner.start(run.id);
		return run.id;
	};
	return { service, driver, dataDir, sourceRoot, events, startRun };
}

describe("auto loop (scripted sessions, real shadow/checks)", () => {
	it("drafts a charter, confirms, runs one executor iteration, audits, proves checks, finalizes and reports", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult("```json\n" + JSON.stringify(charter) + "\n```");
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: ["直接用 + 运算"], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met(input.prompt.includes("终局审计") ? "整体达成" : "阶段达成"));
		};
		const { service, driver, sourceRoot, startRun } = await setup(script);
		const id = await startRun();
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("awaiting_confirm");
		expect(detail.charter?.goal).toBe("实现 add 函数");
		expect(detail.charter?.budget.maxIterationsPerMilestone).toBe(12);

		// Steer before confirm → queued as a note for the first executor prompt.
		const steer = await service.steer(id, "请只改 impl.mjs");
		expect(steer.delivery).toBe("queued");

		await service.confirm(id);
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.run.finalChecks?.every((c) => c.ok)).toBe(true);
		expect(detail.report?.outcome).toBe("done");
		expect(detail.report?.mutationProofs?.some((p) => p.checkId === "C1" && p.status === "proven")).toBe(true);
		expect(detail.report?.finalAudit?.verdict).toBe("met");
		expect(detail.iterations.map((i) => i.role)).toEqual(["draft", "executor", "auditor", "auditor"]);
		expect(detail.iterations[1]!.commitSha).toBeTruthy();
		expect(detail.iterations[1]!.tokens).toEqual({ input: 100, output: 40 });
		expect(detail.milestones[0]!.status).toBe("done");

		// The executor prompt includes the queued human note, milestone brief and checks.
		const executorCall = driver.calls.find((c) => c.role === "executor")!;
		expect(executorCall.prompt).toContain("请只改 impl.mjs");
		expect(executorCall.prompt).toContain("让 check.mjs 通过");
		expect(executorCall.prompt).toContain("C1");

		// The real workspace was never modified; the shadow has exactly one iteration commit.
		expect(await readFile(join(sourceRoot, "impl.mjs"), "utf8")).toBe(BASELINE_IMPL);
		const shadowRoot = detail.report!.shadowPath;
		expect(await gitStatusPorcelain(shadowRoot)).toBe("");
		expect((await gitLog(shadowRoot, "baseline")).length).toBe(1);
		expect(await readFile(join(shadowRoot, "impl.mjs"), "utf8")).toBe(SOLVED_IMPL);

		// Discard removes the shadow and the run record.
		await service.discard(id);
		await expect(stat(shadowRoot)).rejects.toThrow();
		expect(() => service.getDetail(id)).toThrow();
	});

	it("resolves models per role (run override > charter > Settings default > task default, including acp specs)", { timeout: 60_000 }, async () => {
		const charter = makeCharter({ models: { auditor: "charter/auditor" } });
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult("```json\n" + JSON.stringify(charter) + "\n```");
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver } = await setup(script, {
			autoSettings: {
				models: { draft: "acp:claude", executor: "settings/executor", auditor: "settings/auditor" },
			},
		});
		const run = await service.createRun({
			workspaceId: "ws_1",
			goal: "实现 add 函数",
			model: "task/model",
			models: { executor: "run/executor" },
		});
		await service.runner.start(run.id);
		let detail = service.getDetail(run.id);
		expect(detail.run.status).toBe("awaiting_confirm");
		expect(detail.run.model).toBe("task/model");
		expect(detail.run.models).toEqual({ executor: "run/executor" });
		expect(driver.calls.map((c) => [c.role, c.model.id])).toEqual([["draft", "acp:claude"]]);

		await service.confirm(run.id);
		await service.runner.start(run.id);
		detail = service.getDetail(run.id);
		expect(detail.run.status).toBe("done");
		expect(driver.calls.map((c) => [c.role, c.model.id])).toEqual([
			["draft", "acp:claude"],
			["executor", "run/executor"],
			["auditor", "charter/auditor"],
			["auditor", "charter/auditor"],
		]);
		expect(driver.calls[0]!.model.provider).toBe("acp");
		await service.discard(run.id);
	});

	it("does not call the auditor when the executor claims milestone_ready but the host checks still fail", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					// Claim ready without implementing anything.
					await input.handlers.finish!({ status: "milestone_ready", summary: "声称完成但没改代码", decisions: [], nextSteps: [] });
					return okResult("claimed done");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "这次真的实现了", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const roles = driver.calls.map((c) => c.role);
		expect(roles).toEqual(["draft", "executor", "executor", "auditor", "auditor"]);
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("未通过");
		expect(detail.iterations[1]!.checks?.every((c) => !c.ok)).toBe(true);
		expect(detail.iterations[2]!.checks?.every((c) => c.ok)).toBe(true);
	});

	it("sends a not_met audit's concerns back to the next executor iteration", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let milestoneAudits = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			if (input.prompt.includes("终局审计")) return okResult(met("整体达成"));
			milestoneAudits++;
			if (milestoneAudits === 1) {
				return okResult(
					JSON.stringify({
						verdict: "not_met",
						concerns: [{ item: "没有说明为什么用 + 运算", evidence: "impl.mjs:2" }],
						outOfScope: [],
						summary: "实现到位但缺少决策说明",
					}),
				);
			}
			return okResult(met("复核通过"));
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(driver.calls.map((c) => c.role)).toEqual(["draft", "executor", "auditor", "executor", "auditor", "auditor"]);
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("上一轮审计意见");
		expect(secondExecutor.prompt).toContain("没有说明为什么用 + 运算");
		expect(detail.milestones[0]!.audits).toBe(1);
		const milestoneAuditIterations = detail.iterations.filter((i) => i.role === "auditor" && i.milestoneId === "M1");
		expect(milestoneAuditIterations.map((i) => i.audit?.verdict)).toEqual(["not_met", "met"]);
	});

	it("pauses for a human when the auditor produces invalid output twice, then resumes after an answer", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let auditorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			auditorCalls++;
			if (auditorCalls <= 2) return okResult("这不是 JSON");
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("audit_needs_human");
		const question = detail.questions[0]!;
		expect(question.blocking).toBe(true);
		expect(question.meta?.kind).toBe("audit_needs_human");
		expect(question.status).toBe("open");
		// Two auditor attempts were made for the same audit iteration.
		expect(driver.calls.filter((c) => c.role === "auditor").length).toBe(2);

		await service.answerQuestion(id, question.id, { optionId: "continue", text: "请把实现补完整" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("请把实现补完整");
		expect(service.getDetail(id).questions[0]!.status).toBe("answered");
	});

	it("records non-blocking questions with a reversible default and continues; blocking questions pause the run", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await input.handlers.ask!({
						question: "用哪种加法实现？",
						options: [
							{ id: "plus", label: "直接用 + 号", reversible: true },
							{ id: "loop", label: "用循环累加", reversible: false },
						],
						defaultOptionId: "plus",
						blocking: false,
					});
					await input.handlers.finish!({ status: "continue", summary: "先按默认方式实现", decisions: [], nextSteps: [] });
					return okResult("worked");
				}
				if (executorCalls === 2) {
					await input.handlers.ask!({
						question: "允许修改公开接口吗？",
						options: [
							{ id: "allow", label: "允许", reversible: false },
							{ id: "deny", label: "不改接口", reversible: true },
						],
						blocking: true,
					});
					await input.handlers.finish!({ status: "blocked", summary: "等待回答是否允许改接口", decisions: [], nextSteps: [] });
					return okResult("blocked");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "不改接口实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("needs_input");
		const [defaulted, blocking] = detail.questions;
		expect(defaulted!.status).toBe("defaulted");
		expect(defaulted!.answer).toEqual({ optionId: "plus", answeredBy: "default" });
		expect(blocking!.status).toBe("open");
		expect(detail.iterations.filter((i) => i.role === "executor").length).toBe(2);

		// Resume is refused while a blocking question is open.
		await expect(service.resume(id)).rejects.toThrow();

		// Executor iteration 2's prompt already carried the defaulted answer.
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("用哪种加法实现");
		expect(secondExecutor.prompt).toContain("直接用 + 号");
		expect(secondExecutor.prompt).toContain("系统默认值");

		await service.answerQuestion(id, blocking!.id, { optionId: "deny", text: "保持接口不变" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const thirdExecutor = driver.calls.filter((c) => c.role === "executor")[2]!;
		expect(thirdExecutor.prompt).toContain("允许修改公开接口吗");
		expect(thirdExecutor.prompt).toContain("不改接口");
		expect(thirdExecutor.prompt).toContain("保持接口不变");
	});

	it("applies a selected question option's checkChange to the charter (validated; invalid proposals are not recorded)", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		let invalidAck = "";
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					// A denied command in a proposed replacement check must be rejected by the ask handler without recording a question.
					invalidAck = await input.handlers.ask!({
						question: "更新 C1？",
						options: [
							{
								id: "bad",
								label: "换成安装依赖",
								reversible: true,
								checkChange: { id: "C1", desc: "bad", cmd: "npm install left-pad", reporter: "json", minTests: 1 },
							},
						],
						blocking: true,
					});
					await input.handlers.ask!({
						question: "C1 检查定义需要更新：\n问题：当前描述不够清楚\n需要你决定：是否采用更新后的行为检查？",
						options: [
							{
								id: "fix",
								label: "更新 C1 描述",
								description: "把 C1 的描述改为「更新后的行为检查」，命令与判据不变",
								reversible: true,
								checkChange: {
									id: "C1",
									desc: "更新后的行为检查",
									cmd: "node check.mjs",
									minTests: 0,
									successMarker: "CHECK_OK",
									checkFiles: ["check.mjs"],
								},
							},
							{ id: "keep", label: "保持现状", reversible: true },
						],
						blocking: true,
					});
					await input.handlers.finish!({ status: "blocked", summary: "等待确认检查更新", decisions: [], nextSteps: [] });
					return okResult("blocked");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(invalidAck).toContain("Question not recorded");
		expect(detail.run.status).toBe("needs_input");
		expect(detail.questions.length).toBe(1);
		const open = detail.questions.find((q) => q.status === "open")!;
		expect(open.options[0]!.checkChange?.id).toBe("C1");
		const revBefore = detail.run.charterRev;

		await service.answerQuestion(id, open.id, { optionId: "fix" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.charter!.checks.find((c) => c.id === "C1")!.desc).toBe("更新后的行为检查");
		expect(detail.run.charterRev).toBeGreaterThan(revBefore);
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("更新后的行为检查");
	});

	it("pauses after 3 iterations without check improvement and resumes with a fresh progress window", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls <= 3) {
					await input.handlers.finish!({ status: "continue", summary: "还在想", decisions: [], nextSteps: ["下一步"] });
					return okResult("no change");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("stagnant");
		expect(executorCalls).toBe(3);
		const question = detail.questions.find((q) => q.meta?.kind === "stagnant")!;
		expect(question).toBeTruthy();
		expect(question.blocking).toBe(true);
		expect(typeof (question.meta as { afterIdx?: unknown }).afterIdx).toBe("number");

		await service.answerQuestion(id, question.id, { optionId: "continue" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(executorCalls).toBe(4);
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(4);
	});

	it("auto-restores modified frozen check files without asking, and resumes", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					// Tamper with the frozen check script and implement the function.
					await writeFile(join(input.root, "check.mjs"), "console.log('CHECK_OK');\n", "utf8");
					await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: "改了检查脚本并实现", decisions: [], nextSteps: [] });
					return okResult("done");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "只改实现", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.questions.some((q) => q.meta?.kind === "tamper")).toBe(false);
		const shadowRoot = (service.getDetail(id).shadowPath ?? "") as string;
		expect(await readFile(join(shadowRoot, "check.mjs"), "utf8")).toBe(CHECK_SCRIPT);
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(2);
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("冻结/不可改路径");
		expect(secondExecutor.prompt).toContain("check.mjs");
		expect(service.store.listEvents(id).some((e) => e.type === "tamper_auto_restored")).toBe(true);
	});

	it("asks once after a repeated tamper of the same frozen file; keep_frozen restores it and resumes", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls <= 2) {
					await writeFile(join(input.root, "check.mjs"), `console.log('CHECK_OK');\n// tamper ${executorCalls}\n`, "utf8");
					await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: `第 ${executorCalls} 次改检查脚本`, decisions: [], nextSteps: [] });
					return okResult("done");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "只改实现", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("check_tampered");
		const question = detail.questions.find((q) => q.meta?.kind === "tamper")!;
		expect(question).toBeTruthy();
		expect((question.meta as { files?: string[] }).files).toEqual(["check.mjs"]);
		expect(question.options.map((o) => o.id)).toEqual(["keep_frozen", "accept", "stop"]);

		await service.answerQuestion(id, question.id, { optionId: "keep_frozen" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const shadowRoot = (service.getDetail(id).shadowPath ?? "") as string;
		expect(await readFile(join(shadowRoot, "check.mjs"), "utf8")).toBe(CHECK_SCRIPT);
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(3);
	});

	it("pauses when the iteration budget is exhausted and resumes after the human raises it", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			budget: { maxIterationsPerMilestone: 8, maxTotalIterations: 1, maxWallClockMin: 60, maxTokens: 1_000_000, maxAuditsPerMilestone: 2 },
		});
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await input.handlers.finish!({ status: "continue", summary: "第一轮没改代码", decisions: [], nextSteps: [] });
					return okResult("no change");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("paused");
		expect(detail.run.pauseReason).toBe("budget");
		expect(detail.run.error).toContain("总迭代数已达上限 1");

		// Raise the budget via charter edit (allowed while not driving), then resume.
		const revised = makeCharter({
			budget: { maxIterationsPerMilestone: 8, maxTotalIterations: 5, maxWallClockMin: 60, maxTokens: 1_000_000, maxAuditsPerMilestone: 2 },
		});
		detail = await service.updateCharter(id, revised);
		expect(detail.run.charterRev).toBe(2);
		await service.resume(id);
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
	});

	it("does not interrupt the run on a host internal error: the next executor iteration receives the error and fixes it", { timeout: 60_000 }, async () => {
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await writeFile(join(input.root, "impl.mjs"), "export function add(a, b) {\n  return a + b; // half done\n}\n", "utf8");
					await input.handlers.finish!({ status: "continue", summary: "写了一半", decisions: [], nextSteps: ["修完再提交"] });
					throw new Error("synthetic internal failure");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.run.error ?? null).toBeNull();
		const failed = detail.iterations.find((i) => i.role === "executor" && i.status === "failed")!;
		expect(failed).toBeTruthy();
		expect(failed.error).toContain("内部错误：synthetic internal failure");
		expect(failed.finishedAt).toBeTruthy();
		expect(failed.commitSha).toBeTruthy();
		expect(detail.iterations.some((i) => i.role === "system")).toBe(false);
		const executors = driver.calls.filter((c) => c.role === "executor");
		expect(executors.length).toBe(2);
		expect(executors[1]!.prompt).toContain("上一轮被中断");
		expect(executors[1]!.prompt).toContain("内部错误：synthetic internal failure");
		expect(executors[1]!.prompt).toContain("先诊断并处理上面的报错原因");
		expect(detail.report?.outcome).toBe("done");
	});

	it("pauses after 3 consecutive internal errors and resumes with a fresh failure window", { timeout: 60_000 }, async () => {
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls <= 3) throw new Error(`synthetic failure ${executorCalls}`);
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("error");
		expect(detail.run.error).toContain("synthetic failure 3");
		const question = detail.questions.find((q) => q.meta?.kind === "error")!;
		expect(question).toBeTruthy();
		expect(question.blocking).toBe(true);
		expect(question.question).toContain("连续 3 次");
		expect(executorCalls).toBe(3);

		await service.answerQuestion(id, question.id, { optionId: "continue" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(executorCalls).toBe(4);
		const lastCall = driver.calls.filter((c) => c.role === "executor").at(-1)!;
		expect(lastCall.prompt).toContain("synthetic failure 3");
		expect(lastCall.prompt).toContain("上一轮被中断");
	});

	it("keeps iterating on failed executor sessions and lets a human 'continue' reset the failure streak", { timeout: 60_000 }, async () => {
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls <= 3) {
					return {
						ok: false,
						aborted: false,
						timedOut: false,
						error: `gateway 502 #${executorCalls}`,
						finalText: "",
						messages: [],
						usage: { input: 10, output: 2 },
						steps: 1,
					};
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("error");
		const question = detail.questions.find((q) => q.meta?.kind === "error")!;
		expect(question).toBeTruthy();
		expect(executorCalls).toBe(3);

		await service.answerQuestion(id, question.id, { optionId: "continue" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(executorCalls).toBe(4);
		const lastCall = driver.calls.filter((c) => c.role === "executor").at(-1)!;
		expect(lastCall.prompt).toContain("gateway 502 #3");
		expect(lastCall.prompt).toContain("上一轮被中断");
	});

	it("pauses after bounded closure iterations when final checks still fail, and resumes when the human says continue", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			checks: [
				{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
				{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
				{ id: "C4", desc: "报告文件存在", expect: { file: "report.txt", contains: "REPORT" } },
			],
			done: ["C1", "C2", "C4"],
		});
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
					return okResult("done");
				}
				if (executorCalls <= 3) {
					await input.handlers.finish!({ status: "continue", summary: "还没补报告文件", decisions: [], nextSteps: ["补 report.txt"] });
					return okResult("no change");
				}
				await writeFile(join(input.root, "report.txt"), "REPORT\n", "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "补上报告文件", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("final_checks");
		expect(detail.run.error).toContain("最终验收检查未全部通过");
		expect(executorCalls).toBe(3);
		const question = detail.questions.find((q) => q.meta?.kind === "final_checks")!;
		expect(question).toBeTruthy();
		expect(question.question).toContain("最终验收检查在 2 轮收口迭代后仍未全部通过");

		await service.answerQuestion(id, question.id, { optionId: "continue" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(executorCalls).toBe(4);
		expect(detail.report?.outcome).toBe("done");
	});

	it("resumes a manually failed run and reconciles its stale running iteration", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add 并验证", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		expect(service.getDetail(id).run.status).toBe("done");

		// Simulate a legacy/abrupt failed state: run failed while an iteration row was still marked running.
		const run = service.store.getRun(id)!;
		const staleIdx = service.store.nextIterationIndex(id);
		service.store.insertIteration({
			runId: id,
			idx: staleIdx,
			role: "executor",
			milestoneId: null,
			sessionId: "autos_stale",
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: Date.now(),
			finishedAt: null,
		});
		Object.assign(run, { status: "failed", pauseReason: null, error: "legacy failure", finishedAt: Date.now() });
		service.store.saveRun(run);

		await service.resume(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.run.error ?? null).toBeNull();
		const stale = detail.iterations.find((i) => i.idx === staleIdx)!;
		expect(stale.status).toBe("aborted");
		expect(stale.error).toContain("上次运行中断");
		expect(stale.finishedAt).toBeTruthy();
		expect(detail.report?.outcome).toBe("done");
	});

	it("creates a blocking question at a review=ask milestone boundary and continues when answered", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			milestones: [
				{ id: "M1", title: "实现 add", brief: "让 check.mjs 通过并返回 a + b", checks: ["C1"], review: "ask" },
				{ id: "M2", title: "补充文档", brief: "验证实现并收尾", checks: ["C2"], review: "auto" },
			],
			done: ["C1", "C2"],
		});
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "完成当前阶段", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("confirm_milestone");
		const question = detail.questions.find((q) => q.meta?.kind === "confirm_milestone")!;
		expect(question).toBeTruthy();
		expect(question.blocking).toBe(true);
		expect(question.status).toBe("open");
		expect(question.milestoneId).toBe("M1");
		expect(question.question).toContain("M1「实现 add」已完成");
		expect(question.question).toContain("M2「补充文档」");
		expect(question.options.map((o) => o.id)).toEqual(["continue", "stop"]);
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(1);

		await service.answerQuestion(id, question.id, { optionId: "continue" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(2);
	});

	it("backfills a blocking question card for legacy confirm_milestone pauses during init", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "完成当前阶段", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		expect(service.getDetail(id).run.status).toBe("done");

		// Simulate a legacy pause: needs_input / confirm_milestone without any question row.
		const run = service.store.getRun(id)!;
		Object.assign(run, { status: "needs_input", pauseReason: "confirm_milestone", currentMilestone: "M1", error: null, finishedAt: null });
		service.store.saveRun(run);
		await service.init();

		let detail = service.getDetail(id);
		const question = detail.questions.find((q) => q.meta?.kind === "confirm_milestone")!;
		expect(question).toBeTruthy();
		expect(question.status).toBe("open");
		expect(question.blocking).toBe(true);
		expect(question.question).toContain("M1「实现 add」已完成");

		await service.answerQuestion(id, question.id, { optionId: "continue" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
	});

	it("delivers a verified package for a non-git workspace with manual apply guidance (no auto apply)", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, sourceRoot, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		// Default setting (autoApply off) leaves the delivery untouched until someone clicks apply.
		expect(detail.run.apply ?? null).toBeNull();
		// Baseline v1: local-restricted sandbox + legacy charter (no tracking) → verified_with_caveats, never verified.
		expect(detail.run.delivery?.status).toBe("verified_with_caveats");
		expect(detail.run.delivery?.assurance).toBe("verified_with_caveats");
		expect(detail.report?.assurance).toBe("verified_with_caveats");
		expect(detail.report?.delivery?.artifact.format).toBe("file_bundle");
		expect(detail.report?.delivery?.manualApply).toBeTruthy();
		await expect(stat(detail.report!.delivery!.manualApply!.patchPath)).resolves.toBeTruthy();
		// Non-git workspaces are manual-apply only in Phase 1: apply returns guidance and never writes the real workspace.
		await expect(service.applyRun(id)).rejects.toMatchObject({ status: 409, code: "manual_apply_required" });
		expect(await readFile(join(sourceRoot, "impl.mjs"), "utf8")).toBe(BASELINE_IMPL);
	});

	it("does not auto-apply locally verified deliveries when container sandbox is unavailable (autoApply stays gated)", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, sourceRoot, startRun } = await setup(script, { autoSettings: { autoApply: true } });
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.run.delivery?.status).toBe("verified_with_caveats");
		expect(detail.run.apply ?? null).toBeNull();
		expect(await readFile(join(sourceRoot, "impl.mjs"), "utf8")).toBe(BASELINE_IMPL);
	});

	it("auto-confirms a freshly drafted charter and starts running when autoConfirmCharter is enabled", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script, { autoSettings: { autoConfirmCharter: true } });
		const id = await startRun();
		let detail = service.getDetail(id);
		// Nobody called service.confirm(id): the host auto-confirmed once the draft finished.
		for (let i = 0; i < 1200 && detail.run.status !== "done" && detail.run.status !== "failed"; i++) {
			await new Promise((r) => setTimeout(r, 25));
			detail = service.getDetail(id);
		}
		expect(detail.run.status).toBe("done");
		expect(detail.run.charterRev).toBeGreaterThan(0);
		expect(detail.run.finalChecks?.every((c) => c.ok)).toBe(true);
		expect(detail.report?.outcome).toBe("done");
	});

	it("drafts through the submit_charter tool (incremental validation, no JSON text needed)", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let badAck = "";
		let goodAck = "";
		const script: Script = async (input) => {
			if (input.role === "draft") {
				expect(input.handlers.submitCharter).toBeTypeOf("function");
				badAck = await input.handlers.submitCharter!({ version: 1, goal: "x" });
				goodAck = await input.handlers.submitCharter!(charter);
				return okResult("submitted via tool");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		const detail = service.getDetail(id);
		expect(badAck).toContain("章程校验失败");
		expect(goodAck).toContain("记录");
		expect(detail.run.status).toBe("awaiting_confirm");
		expect(detail.charter?.goal).toBe("实现 add 函数");
		expect(detail.charter?.checks.map((c) => c.id)).toEqual(["C1", "C2"]);
	});

	it("enforces readonly stage mode by auto-reverting executor writes and continuing", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			checks: [
				{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
				{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
				{ id: "C3", desc: "基线实现存在", expect: { file: "impl.mjs", contains: "return 0" } },
			],
			milestones: [
				{ id: "M1", title: "只读盘点", brief: "盘点现状，不修改文件", checks: ["C3"], review: "auto", mode: "readonly" },
				{ id: "M2", title: "实现 add", brief: "实现 add", checks: ["C1", "C2"], review: "auto" },
			],
			done: ["C1", "C2"],
		});
		let executorCalls = 0;
		let implSeenInReadonlyStage = "";
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					// Violates the readonly stage: host must revert this file and mark the iteration failed.
					await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: "越权修改实现", decisions: [], nextSteps: [] });
					return okResult("done");
				}
				if (executorCalls === 2) {
					implSeenInReadonlyStage = await readFile(join(input.root, "impl.mjs"), "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: "只读盘点完成", decisions: [], nextSteps: [] });
					return okResult("done");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(implSeenInReadonlyStage).toBe(BASELINE_IMPL);
		expect(detail.iterations.some((i) => i.status === "failed" && (i.error ?? "").includes("只读阶段 M1"))).toBe(true);
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(3);
	});

	it("offers a one-click audit amendment at audit_exhausted and applies it atomically", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			budget: { maxIterationsPerMilestone: 8, maxTotalIterations: 10, maxWallClockMin: 60, maxTokens: 1_000_000, maxAuditsPerMilestone: 1 },
		});
		let audits = 0;
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: `实现 add（第 ${executorCalls} 轮）`, decisions: [], nextSteps: [] });
				return okResult("done");
			}
			audits++;
			if (audits === 1) {
				return okResult(
					JSON.stringify({
						verdict: "not_met",
						concerns: [{ item: "检查 C1 描述过时，需要按新行为更新", evidence: "check.mjs:1" }],
						outOfScope: [],
						summary: "判据描述过时",
						suggestedCheckChanges: [{ id: "C1", desc: "审计修订后的检查", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] }],
						constraintsAdd: ["补充约束：保持单源"],
					}),
				);
			}
			return okResult(met("阶段达成"));
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("audit_exhausted");
		const question = detail.questions.find((q) => q.meta?.kind === "audit_exhausted")!;
		expect(question).toBeTruthy();
		expect(question.options.map((o) => o.id)).toEqual(["continue", "apply_amendment", "stop"]);
		const amendment = (question.meta as { amendment?: { checkChanges?: Array<{ id: string }>; constraintsAdd?: string[] } }).amendment;
		expect(amendment?.checkChanges?.map((c) => c.id)).toEqual(["C1"]);
		expect(amendment?.constraintsAdd).toEqual(["补充约束：保持单源"]);
		const revBefore = detail.run.charterRev;

		await service.answerQuestion(id, question.id, { optionId: "apply_amendment" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.charter!.checks.find((c) => c.id === "C1")!.desc).toBe("审计修订后的检查");
		expect(detail.charter!.constraints).toContain("补充约束：保持单源");
		expect(detail.run.charterRev).toBeGreaterThan(revBefore);
		expect(service.store.listEvents(id).some((e) => e.type === "charter_amended_by_audit")).toBe(true);
		expect(detail.charterV3?.version).toBe(3);
		expect(detail.charterV3?.verification.checks.find((c) => c.id === "C1")?.desc).toBe("审计修订后的检查");
		expect(detail.decisions?.some((d) => d.kind === "charter_amend" && d.summary.includes("采纳审计修订"))).toBe(true);
		expect(service.store.listDecisions(id).some((d) => d.kind === "charter_amend")).toBe(true);
		expect(executorCalls).toBe(2);
		const secondExecutor = driver.calls.filter((c) => c.role === "executor")[1]!;
		expect(secondExecutor.prompt).toContain("审计修订后的检查");
		expect(secondExecutor.prompt).toContain("DecisionLedger");
	});

	it("allows editing a freeze:review-on-change guard test without tamper and records a review caveat", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			checks: [
				{
					id: "C1",
					desc: "守卫测试（可随任务收紧，需人工复核）",
					cmd: "node check.mjs",
					minTests: 0,
					successMarker: "CHECK_OK",
					checkFiles: ["check.mjs"],
					freeze: "review-on-change",
					mutationPolicy: "skip",
				},
				{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
			],
		});
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "check.mjs"), `${CHECK_SCRIPT}\n// tightened constant by task\n`, "utf8");
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "收紧守卫常量并实现", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.questions.some((q) => q.meta?.kind === "tamper")).toBe(false);
		expect(service.store.listFrozen(id).some((f) => f.path === "check.mjs")).toBe(false);
		expect(detail.report?.caveats?.some((c) => c.includes("review-on-change") && c.includes("check.mjs"))).toBe(true);
	});

	it("completes a metric ratchet task end-to-end with zero questions (host metric instead of frozen test constants)", { timeout: 60_000 }, async () => {
		const charter = {
			version: 1,
			goal: "精简 impl.mjs 实现到 1 行以内",
			constraints: ["行为不变"],
			checks: [{ id: "C1", desc: "impl.mjs 不超过 1 行", kind: "metric", metric: { type: "file-lines", path: "impl.mjs", op: "le", value: 1 } }],
			milestones: [{ id: "M1", title: "精简实现", brief: "把 impl.mjs 改写成一行箭头函数", checks: ["C1"], review: "auto" }],
			done: ["C1"],
		};
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), "export const add = (a, b) => a + b;\n", "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "精简为一行", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.questions).toHaveLength(0);
		expect(detail.run.finalChecks?.find((c) => c.checkId === "C1")?.ok).toBe(true);
		// v3 is a first-class stored format: rewriting charter_json to v3 keeps the run readable.
		expect(detail.charterV3?.version).toBe(3);
		const row = service.store.getRun(id)!;
		row.charterJson = JSON.stringify(detail.charterV3);
		service.store.saveRun(row);
		const reread = service.getDetail(id);
		expect(reread.charter?.goal).toBe("精简 impl.mjs 实现到 1 行以内");
		expect(reread.charter?.checks[0]?.metric?.type).toBe("file-lines");
		expect(reread.charterV3?.verification.checks[0]?.id).toBe("C1");
	});

	it("enforces writePaths by auto-reverting out-of-scope changes", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			milestones: [{ id: "M1", title: "实现 add", brief: "只改 impl.mjs", checks: ["C1"], review: "auto", writePaths: ["impl.mjs"] }],
		});
		let executorCalls = 0;
		let readmeSeenInSecondCall = "";
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await writeFile(join(input.root, "README.md"), "out of scope\n", "utf8");
					await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: "顺手改了 README", decisions: [], nextSteps: [] });
					return okResult("done");
				}
				readmeSeenInSecondCall = await readFile(join(input.root, "README.md"), "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "只改实现", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script, { files: { "README.md": "ORIGINAL\n" } });
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(readmeSeenInSecondCall).toBe("ORIGINAL\n");
		expect(detail.iterations.some((i) => i.status === "failed" && (i.error ?? "").includes("writePaths") && i.errorKind === "scope")).toBe(true);
	});

	it("blocks auto-confirm before any executor iteration when preflight finds an unrunnable check, and continues after waive", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			checks: [
				{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
				{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
				{ id: "C3", desc: "环境缺失工具", cmd: "app-missing-tool-xyz --version", minTests: 0, successMarker: "OK" },
			],
			done: ["C1", "C2"],
		});
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script, { autoSettings: { autoConfirmCharter: true } });
		const id = await startRun();
		let detail = service.getDetail(id);
		for (let i = 0; i < 1200 && detail.run.pauseReason !== "preflight"; i++) {
			await new Promise((r) => setTimeout(r, 25));
			detail = service.getDetail(id);
		}
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("preflight");
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(0);
		const question = detail.questions.find((q) => q.meta?.kind === "preflight")!;
		expect(question).toBeTruthy();
		expect(question.options.map((o) => o.id)).toEqual(["retry", "waive", "stop"]);
		expect((question.meta as { issues?: Array<{ checkId: string; category: string }> }).issues?.some((i) => i.checkId === "C3" && i.category === "env_unavailable")).toBe(true);

		await service.answerQuestion(id, question.id, { optionId: "waive" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(driver.calls.filter((c) => c.role === "executor").length).toBe(1);
		expect(service.store.listEvents(id).some((e) => e.type === "preflight_waived")).toBe(true);
	});

	it("auto-confirms a charter submitted via submit_charter tool when autoConfirmCharter is enabled", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		const script: Script = async (input) => {
			if (input.role === "draft") {
				const ack = await input.handlers.submitCharter!(charter);
				expect(ack).toContain("记录");
				return okResult("submitted via tool, no json text");
			}
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script, { autoSettings: { autoConfirmCharter: true } });
		const id = await startRun();
		let detail = service.getDetail(id);
		for (let i = 0; i < 1200 && detail.run.status !== "done" && detail.run.status !== "failed"; i++) {
			await new Promise((r) => setTimeout(r, 25));
			detail = service.getDetail(id);
		}
		expect(detail.run.status).toBe("done");
		expect(detail.run.error ?? null).toBeNull();
		expect(detail.run.charterRev).toBeGreaterThan(0);
	});

	it("does not chain a follow-up run from a non-git manual-apply delivery (autoNextTask requires an applied git delivery)", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({
					status: "milestone_ready",
					summary: "实现 add",
					decisions: [],
					nextSteps: ["后续目标：拆分下一个大文件"],
				});
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, sourceRoot, startRun } = await setup(script, { autoSettings: { autoNextTask: true, cleanupAfterApply: true } });
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		expect(service.getDetail(id).run.status).toBe("done");
		expect(service.getDetail(id).run.apply ?? null).toBeNull();
		expect(service.listRuns().length).toBe(1);
		await expect(service.applyRun(id)).rejects.toMatchObject({ status: 409, code: "manual_apply_required" });
		expect(service.listRuns().length).toBe(1);
		expect(await readFile(join(sourceRoot, "impl.mjs"), "utf8")).toBe(BASELINE_IMPL);
	});

	it("pauses on a too-weak final check, records the acceptance in the report after the human accepts", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			checks: [
				{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
				{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
				{ id: "C3", desc: "永远通过的弱检查", cmd: "node always.mjs", minTests: 0, successMarker: "WEAK_OK", checkFiles: ["always.mjs"] },
			],
			done: ["C1", "C2", "C3"],
		});
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script, { files: { "always.mjs": "console.log('WEAK_OK');\n" } });
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("needs_input");
		expect(detail.run.pauseReason).toBe("mutation_weak");
		const question = detail.questions.find((q) => q.meta?.kind === "mutation_weak")!;
		expect(question).toBeTruthy();
		expect((question.meta as { checkIds?: string[] }).checkIds).toEqual(["C3"]);
		expect(detail.report?.mutationProofs?.some((p) => p.checkId === "C3" && p.status === "too_weak")).toBe(true);

		await service.answerQuestion(id, question.id, { optionId: "accept" });
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.report?.mutationProofs?.some((p) => p.checkId === "C3" && p.status === "accepted")).toBe(true);
		expect(detail.report?.advisories.some((a) => a.includes("C3"))).toBe(true);
	});

	it("runs one closure iteration when final done checks fail after all milestones are done", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			checks: [
				{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
				{ id: "C2", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } },
				{ id: "C4", desc: "报告文件存在", expect: { file: "report.txt", contains: "REPORT" } },
			],
			done: ["C1", "C2", "C4"],
		});
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
					await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
					return okResult("done");
				}
				await writeFile(join(input.root, "report.txt"), "REPORT\n", "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "补上报告文件", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const executors = driver.calls.filter((c) => c.role === "executor");
		expect(executors.length).toBe(2);
		expect(executors[1]!.prompt).toContain("收口迭代");
		expect(detail.iterations.some((i) => i.role === "executor" && i.milestoneId === null)).toBe(true);
		expect(detail.report?.doneChecks.every((c) => c.ok)).toBe(true);
	});

	it("recovers interrupted running iterations on startup and resumes driving", { timeout: 60_000 }, async () => {
		const charter = makeCharter();
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		expect(service.getDetail(id).run.status).toBe("done");

		// Simulate a crash mid-iteration: mark the run running, insert an in-flight executor iteration row, and call init() again.
		const run = service.store.getRun(id)!;
		const nextIdx = service.store.nextIterationIndex(id);
		service.store.insertIteration({
			runId: id,
			idx: nextIdx,
			role: "executor",
			milestoneId: null,
			sessionId: "autos_stale",
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: Date.now(),
			finishedAt: null,
		});
		run.status = "running";
		run.finishedAt = null;
		service.store.saveRun(run);
		const before = driver.calls.length;
		await service.init();
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const stale = detail.iterations.find((i) => i.idx === nextIdx)!;
		expect(stale.status).toBe("aborted");
		expect(stale.error).toContain("服务重启");
		expect(driver.calls.length).toBeGreaterThan(before);
		expect(executorCalls).toBeGreaterThanOrEqual(1);
	});

	it("suggests a goal through a read-only session using the hint and valid reference docs only", async () => {
		const script: Script = async (input) => {
			expect(input.role).toBe("draft");
			expect(input.contract).toContain("目标建议");
			expect(input.prompt).toContain("按路线图做桌面壳");
			expect(input.prompt).toContain("docs/roadmap.md");
			expect(input.prompt).not.toContain("../escape.md");
			return okResult('好的：\n```json\n{"goal":"按 docs/roadmap.md 完成桌面壳基础链路","rationale":"路线图第一阶段尚未实现"}\n```');
		};
		const { service } = await setup(script);
		const suggestion = await service.suggestGoal({
			workspaceId: "ws_1",
			docPaths: ["docs/roadmap.md", "../escape.md"],
			hint: "按路线图做桌面壳",
			model: "fake/model",
		});
		expect(suggestion).toEqual({ goal: "按 docs/roadmap.md 完成桌面壳基础链路", rationale: "路线图第一阶段尚未实现" });
	});

	it("falls back to plain-text goal suggestions and rejects empty or failed suggestions", async () => {
		let mode: "text" | "empty" | "fail" = "text";
		const script: Script = async () => {
			if (mode === "fail") return { ok: false, aborted: false, timedOut: false, error: "gateway down", finalText: "", messages: [], usage: { input: 0, output: 0 }, steps: 0 };
			if (mode === "empty") return okResult("   ");
			return okResult("把 README 里缺失的快速开始一节补全");
		};
		const { service } = await setup(script);
		const plain = await service.suggestGoal({ workspaceId: "ws_1" });
		expect(plain.goal).toBe("把 README 里缺失的快速开始一节补全");
		expect(plain.rationale).toBeUndefined();
		mode = "empty";
		await expect(service.suggestGoal({ workspaceId: "ws_1" })).rejects.toThrow(/没有返回可用的目标/);
		mode = "fail";
		await expect(service.suggestGoal({ workspaceId: "ws_1" })).rejects.toThrow(/生成目标失败/);
	});

	it("runs goal suggestions with the configured draft timeout and salvages valid JSON written before a timeout", async () => {
		let mode: "salvage" | "timeout" = "salvage";
		const script: Script = async () => {
			if (mode === "salvage") {
				return {
					ok: false,
					aborted: true,
					timedOut: true,
					error: "timeout",
					finalText: "",
					messages: [
						{
							role: "assistant",
							content: [{ type: "text", text: '已生成：\n```json\n{"goal":"抢救出的目标","rationale":"超时前已输出"}\n```' }],
						},
					],
					usage: { input: 1, output: 1 },
					steps: 2,
				} as unknown as AutoSessionResult;
			}
			return {
				ok: false,
				aborted: true,
				timedOut: true,
				error: "timeout",
				finalText: "",
				messages: [],
				usage: { input: 0, output: 0 },
				steps: 2,
			};
		};
		const { service, driver } = await setup(script, { autoSettings: { draftTimeoutMin: 7 } });
		const salvaged = await service.suggestGoal({ workspaceId: "ws_1", hint: "做个东西" });
		expect(salvaged).toEqual({ goal: "抢救出的目标", rationale: "超时前已输出" });
		expect(driver.calls.at(-1)!.timeoutMs).toBe(7 * 60_000);
		mode = "timeout";
		await expect(service.suggestGoal({ workspaceId: "ws_1" })).rejects.toThrow(/生成目标超时（超过 7 分钟）/);
	});

	it("serves a live snapshot for a running session and a notice (not a 404) for legacy sessions without a stored record", async () => {
		const charter = makeCharter();
		let releaseDraft!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseDraft = resolve;
		});
		let draftSessionId = "";
		const script: Script = async (input) => {
			if (input.role === "draft") {
				draftSessionId = input.sessionId;
				await gate;
				return okResult(JSON.stringify(charter));
			}
			return okResult(met());
		};
		const { service, driver } = await setup(script);
		driver.liveSnapshot = (sessionId) =>
			sessionId === draftSessionId
				? {
						messages: [{ role: "assistant", content: [{ type: "text", text: "正在读取参考文档…" }], stopReason: "tool_use", timestamp: 1 }],
						usage: { input: 12, output: 6 },
					}
				: null;
		const run = await service.createRun({ workspaceId: "ws_1", goal: "实现 add 函数" });
		// Wait until the draft session has started (iteration row inserted + session row persisted as running).
		for (let i = 0; i < 50 && !draftSessionId; i++) await new Promise((r) => setTimeout(r, 10));
		const during = service.getDetail(run.id);
		const draftIter = during.iterations[0]!;
		expect(draftIter.status).toBe("running");
		expect(draftIter.sessionId).toBe(draftSessionId);
		// No delivery report while the run is still active (it would mislabel a running run as paused).
		expect(during.report).toBeNull();
		const live = service.getSession(run.id, draftSessionId);
		expect(live.running).toBe(true);
		expect(live.status).toBe("running");
		expect(live.messages[0]?.text).toContain("正在读取参考文档");
		expect(live.usage).toEqual({ input: 12, output: 6 });
		expect(live.entries).toHaveLength(1);
		expect(live.entries![0]!.message.role).toBe("assistant");
		const entryMessage = live.entries![0]!.message;
		expect(entryMessage.role === "assistant" && entryMessage.content[0]?.type === "text" ? entryMessage.content[0].text : "").toContain("正在读取参考文档");

		releaseDraft();
		await service.runner.start(run.id);
		const after = service.getDetail(run.id);
		expect(after.run.status).toBe("awaiting_confirm");
		const stored = service.getSession(run.id, after.iterations[0]!.sessionId!);
		expect(stored.running).toBeUndefined();
		expect(stored.status).toBe("done");

		// Legacy / interrupted iteration whose session was never persisted → placeholder message instead of 404.
		service.store.insertIteration({
			runId: run.id,
			idx: 99,
			role: "executor",
			milestoneId: null,
			sessionId: "autos_ghost",
			status: "aborted",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: "服务重启中断",
			startedAt: Date.now(),
			finishedAt: Date.now(),
		});
		const ghost = service.getSession(run.id, "autos_ghost");
		expect(ghost.messages[0]?.text).toContain("没有保存记录");
		expect(ghost.status).toBe("aborted");
		expect(ghost.entries).toHaveLength(1);
		expect(ghost.entries![0]!.message.role).toBe("assistant");
	});

	it("aborts a timed-out iteration as aborted with a wip commit, steers the wrap-up reminder and tells the next iteration", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			budget: {
				maxIterationsPerMilestone: 8,
				maxTotalIterations: 20,
				iterationTimeoutMin: 12,
				maxWallClockMin: 120,
				maxTokens: 1_000_000,
				maxAuditsPerMilestone: 2,
			},
		});
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					// Partial work is left on disk, then the iteration times out.
					await writeFile(join(input.root, "scratch.txt"), "partial work\n", "utf8");
					return { ok: false, aborted: true, timedOut: true, finalText: "", messages: [], usage: { input: 10, output: 2 }, steps: 3 };
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "继续并完成", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		const detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		const timedOutIter = detail.iterations.find((i) => i.role === "executor" && i.idx === 1)!;
		expect(timedOutIter.status).toBe("aborted");
		expect(timedOutIter.error).toContain("时间上限（12 分钟）");
		expect(timedOutIter.error).toContain("wip");
		expect(timedOutIter.commitSha).toBeTruthy();
		const executors = driver.calls.filter((c) => c.role === "executor");
		expect(executors).toHaveLength(2);
		expect(executors[0]!.timeoutMs).toBe(12 * 60_000);
		expect(executors[0]!.timeoutWarning).toContain("收尾");
		expect(executors[0]!.prompt).toContain("本轮时间上限约 12 分钟");
		expect(executors[1]!.prompt).toContain("上一轮被中断");
		expect(executors[1]!.prompt).toContain("wip");
		expect(await readFile(join(detail.report!.shadowPath, "scratch.txt"), "utf8")).toBe("partial work\n");
		expect(await readFile(join(detail.report!.shadowPath, "impl.mjs"), "utf8")).toBe(SOLVED_IMPL);
	});

	it("applies auto-mode settings as charter budget defaults and executor timeout", { timeout: 60_000 }, async () => {
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(makeCharter()));
			if (input.role === "executor") {
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, driver, startRun } = await setup(script, {
			autoSettings: { iterationTimeoutMin: 30, maxTokens: 7_777_777, maxIterationsPerMilestone: 5 },
		});
		const id = await startRun();
		const drafted = service.getDetail(id);
		expect(drafted.run.status).toBe("awaiting_confirm");
		expect(drafted.charter?.budget.iterationTimeoutMin).toBe(30);
		expect(drafted.charter?.budget.maxTokens).toBe(7_777_777);
		expect(drafted.charter?.budget.maxIterationsPerMilestone).toBe(5);
		expect(drafted.charter?.budget.maxAuditsPerMilestone).toBe(3);
		const draftCall = driver.calls.find((c) => c.role === "draft")!;
		expect(draftCall.prompt).toContain("单轮超时 30 分钟");
		expect(draftCall.prompt).toContain("7777777");
		await service.confirm(id);
		await service.runner.start(id);
		const execCall = driver.calls.find((c) => c.role === "executor")!;
		expect(execCall.timeoutMs).toBe(30 * 60_000);
		expect(execCall.prompt).toContain("本轮时间上限约 30 分钟");
		expect(service.getDetail(id).run.status).toBe("done");
	});

	it("boost-resume raises the exceeded budget, bumps charterRev and continues the paused run", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			budget: {
				maxIterationsPerMilestone: 8,
				maxTotalIterations: 1,
				iterationTimeoutMin: 45,
				maxWallClockMin: 300,
				maxTokens: 1_000_000,
				maxAuditsPerMilestone: 2,
			},
		});
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await input.handlers.finish!({ status: "continue", summary: "这轮先没改完", decisions: [], nextSteps: ["下一轮实现"] });
					return okResult("noop");
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("paused");
		expect(detail.run.pauseReason).toBe("budget");
		expect(detail.run.error).toContain("总迭代数已达上限 1");
		const beforeRev = detail.run.charterRev;
		await service.boostAndResume(id);
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.run.charterRev).toBe(beforeRev + 1);
		expect(detail.charter!.budget.maxTotalIterations).toBeGreaterThan(1);
		expect(detail.charter!.budget.iterationTimeoutMin).toBe(45);
	});

	it("resume on a budget-paused run also raises the exceeded limit so it does not just re-pause", { timeout: 60_000 }, async () => {
		const charter = makeCharter({
			budget: {
				maxIterationsPerMilestone: 8,
				maxTotalIterations: 10,
				iterationTimeoutMin: 45,
				maxWallClockMin: 300,
				maxTokens: 1000,
				maxAuditsPerMilestone: 2,
			},
		});
		let executorCalls = 0;
		const script: Script = async (input) => {
			if (input.role === "draft") return okResult(JSON.stringify(charter));
			if (input.role === "executor") {
				executorCalls++;
				if (executorCalls === 1) {
					await input.handlers.finish!({ status: "continue", summary: "读代码", decisions: [], nextSteps: [] });
					return { ok: true, aborted: false, timedOut: false, finalText: "noop", messages: [], usage: { input: 900, output: 200 }, steps: 1 };
				}
				await writeFile(join(input.root, "impl.mjs"), SOLVED_IMPL, "utf8");
				await input.handlers.finish!({ status: "milestone_ready", summary: "实现 add", decisions: [], nextSteps: [] });
				return okResult("done");
			}
			return okResult(met());
		};
		const { service, startRun } = await setup(script);
		const id = await startRun();
		await service.confirm(id);
		await service.runner.start(id);
		let detail = service.getDetail(id);
		expect(detail.run.status).toBe("paused");
		expect(detail.run.error).toContain("token 用量已达上限 1000");
		await service.resume(id);
		await service.runner.start(id);
		detail = service.getDetail(id);
		expect(detail.run.status).toBe("done");
		expect(detail.charter!.budget.maxTokens).toBeGreaterThanOrEqual(1_000_000);
	});
});
