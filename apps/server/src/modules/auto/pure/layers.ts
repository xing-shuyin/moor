import type {
	AutoAuditConcern,
	AutoAuditResult,
	AutoBudget,
	AutoCharter,
	AutoCheck,
	AutoLayerNode,
	AutoLayerSlotId,
	AutoPipeline,
	AutoSuggestedCheck,
} from "@app/protocol";
import type { ContractCaps, PipelineCaps, PipelineIssue, PreparedPipeline } from "../core/pipeline.js";
import { preparePipeline } from "../core/pipeline.js";
import { validateCharter, type CharterValidation } from "./charter.js";
import { fromCharterV3, isCharterV3 } from "./charter-v3.js";
import { lintCharterConsistency } from "./consistency.js";
import type { AuditPromptInput } from "./prompts.js";
import {
	AUDITOR_CONTRACT,
	DRAFT_CONTRACT,
	EXECUTOR_CONTRACT,
	buildAuditPrompt,
	buildDraftPrompt,
} from "./prompts.js";
import { extractJsonObject } from "./parse.js";
import { parseAuditResult } from "./decide.js";
import { validateAcceptance } from "./acceptance.js";

/** Baseline v1 auto-layer contracts, slot metadata and contract-specific prompt/extract adapters (pure, no IO). */

export const AUTO_SLOT_IDS: readonly AutoLayerSlotId[] = ["draft", "executor", "checks", "review", "finalReview", "mutation", "report"];

export interface AutoSlotMeta {
	id: AutoLayerSlotId;
	label: string;
	description: string;
	contract: string;
	editable: boolean;
	skippable: boolean;
	effects: "none" | "workspace-write";
	role?: "draft" | "executor" | "auditor";
	hostImpls: string[];
	defaultNode: AutoLayerNode;
}

export const AUTO_SLOT_META: Record<AutoLayerSlotId, AutoSlotMeta> = {
	draft: {
		id: "draft",
		label: "章程层",
		description: "只读规划：起草章程（目标/约束/检查/阶段/预算）。首期固定单模型。",
		contract: "plan",
		editable: true,
		skippable: false,
		effects: "none",
		role: "draft",
		hostImpls: [],
		defaultNode: { kind: "model" },
	},
	executor: {
		id: "executor",
		label: "执行层",
		description: "唯一写者：每轮在影子工作区里工作并提交，结束前写交接单。首期固定单模型。",
		contract: "execute",
		editable: true,
		skippable: false,
		effects: "workspace-write",
		role: "executor",
		hostImpls: [],
		defaultNode: { kind: "model" },
	},
	checks: {
		id: "checks",
		label: "检查层",
		description: "宿主权威验收：冻结判据、结构化解析、超时与命令筛选，不可由模型替换。",
		contract: "checks",
		editable: false,
		skippable: false,
		effects: "none",
		hostImpls: ["checks"],
		defaultNode: { kind: "host", impl: "checks" },
	},
	review: {
		id: "review",
		label: "审阅层",
		description: "阶段边界只读审阅（首期固定单模型或跳过，多模型会审后置）。",
		contract: "review",
		editable: true,
		skippable: true,
		effects: "none",
		role: "auditor",
		hostImpls: [],
		defaultNode: { kind: "model" },
	},
	finalReview: {
		id: "finalReview",
		label: "终审层",
		description: "终局只读审阅（advisory，只进报告；首期固定单模型或跳过）。",
		contract: "review",
		editable: true,
		skippable: true,
		effects: "none",
		role: "auditor",
		hostImpls: [],
		defaultNode: { kind: "model" },
	},
	mutation: {
		id: "mutation",
		label: "反证层",
		description: "宿主变异/基线回退反证：在临时干净副本上验证检查能变红再变绿。不可由模型替换。",
		contract: "mutation",
		editable: false,
		skippable: false,
		effects: "none",
		hostImpls: ["mutation"],
		defaultNode: { kind: "host", impl: "mutation" },
	},
	report: {
		id: "report",
		label: "报告层",
		description: "宿主交付报告：结果、检查、反证、审阅意见与成本。不可由模型替换。",
		contract: "report",
		editable: false,
		skippable: false,
		effects: "none",
		hostImpls: ["report"],
		defaultNode: { kind: "host", impl: "report" },
	},
};

/** Capability metadata for the fixed baseline pipeline: only model/host/skip nodes exist. */
export const AUTO_CONTRACT_CAPS: Record<string, ContractCaps> = {
	plan: { model: true, combine: false, rule: false, policies: [] },
	execute: { model: true, combine: false, rule: false, policies: [] },
	checks: { model: false, combine: false, rule: false, policies: [] },
	review: { model: true, combine: false, rule: false, policies: [] },
	mutation: { model: false, combine: false, rule: false, policies: [] },
	report: { model: false, combine: false, rule: false, policies: [] },
};

export const AUTO_PIPELINE_CAPS: PipelineCaps = {
	slots: Object.fromEntries(
		AUTO_SLOT_IDS.map((id) => {
			const meta = AUTO_SLOT_META[id];
			return [
				id,
				{
					id,
					contract: meta.contract,
					editable: meta.editable,
					skippable: meta.skippable,
					effects: meta.effects,
					defaultNode: meta.defaultNode,
					hostImpls: meta.hostImpls,
				},
			];
		}),
	),
	contracts: AUTO_CONTRACT_CAPS,
};

export function compileAutoPipeline(raw: unknown): PreparedPipeline {
	return preparePipeline(raw, AUTO_PIPELINE_CAPS);
}

export function defaultAutoPipeline(): AutoPipeline {
	return compileAutoPipeline(undefined).pipeline;
}

/** Resolve a slot node from a charter's pipeline or fall back to the default node. */
export function slotNodeFromPipeline(pipeline: AutoPipeline | undefined | null, slot: AutoLayerSlotId): AutoLayerNode {
	const node = pipeline?.[slot];
	if (node) {
		const prepared = compileAutoPipeline({ [slot]: node });
		if (prepared.issues.length === 0) return prepared.resolved[slot]!;
	}
	return AUTO_SLOT_META[slot].defaultNode;
}

/** Validate a charter including its layer pipeline (normalizes pipeline; errors include pipeline.<slot> paths). */
export function validateAutoCharter(input: unknown, budgetDefaults?: Partial<AutoBudget>): CharterValidation {
	// Accept v3 (contract / plan / verification) as a first-class input format; convert losslessly to v1 for validation.
	const source: unknown = isCharterV3(input) ? fromCharterV3(input) : input;
	const base = validateCharter(source, budgetDefaults);
	if (!base.ok) return base;
	const rawPipeline = source && typeof source === "object" && !Array.isArray(source) ? (source as Record<string, unknown>).pipeline : undefined;
	const prepared = compileAutoPipeline(rawPipeline);
	if (prepared.issues.length > 0) {
		return { ok: false, errors: prepared.issues.map((issue) => `${issue.path}: ${issue.message}`) };
	}
	if (rawPipeline !== undefined && rawPipeline !== null) base.charter.pipeline = prepared.pipeline;
	const acceptanceErrors: string[] = [];
	validateAcceptance(base.charter, source, acceptanceErrors);
	if (acceptanceErrors.length > 0) return { ok: false, errors: acceptanceErrors };
	// The normalized charter is what gets stored and later re-validated on confirm/edit. Make sure that
	// re-validating it is also valid (idempotent normalizers); otherwise the draft would appear valid now
	// but fail later with a stale-looking「章程不合格」instead of being sent back to the planner for rework.
	const normalizedInput = JSON.parse(JSON.stringify(base.charter)) as Record<string, unknown>;
	const stableErrors: string[] = [];
	validateAcceptance(base.charter, normalizedInput, stableErrors);
	if (stableErrors.length > 0) return { ok: false, errors: stableErrors.map((e) => `规范化后仍不合格：${e}`) };
	// Consistency compiler: block charter ↔ process contradictions at draft/confirm/edit/checkChange time
	// (editing frozen inputs, self-referential ratchet exams, contradictory check policies).
	const consistency = lintCharterConsistency(base.charter);
	if (consistency.errors.length > 0) {
		return { ok: false, errors: consistency.errors.map((e) => `章程一致性检查失败：${e}`) };
	}
	return base;
}

/**
 * Validate a proposed check replacement against the current charter using the SAME full validator as
 * confirm/edit (pipeline + acceptance + consistency). Never strips requirements/acceptance/bundle fields.
 */
export function applyCheckChangeValidated(
	charter: AutoCharter,
	check: AutoCheck,
	budgetDefaults?: Partial<AutoBudget>,
): CharterValidation {
	if (!charter.checks.some((item) => item.id === check.id)) {
		return { ok: false, errors: [`checkChange.id: 章程里没有检查 "${check.id}" 可修改`] };
	}
	const candidate: AutoCharter = {
		...charter,
		checks: charter.checks.map((item) => (item.id === check.id ? check : item)),
	};
	return validateAutoCharter(candidate, budgetDefaults);
}

/* ------------------------------------------------------------------ */
/* Model prompt / output adapters per contract                         */
/* ------------------------------------------------------------------ */

export interface PlanLayerInput {
	goal: string;
	docPaths: readonly string[];
	attempt: number;
	previousErrors: readonly string[];
	budgetDefaults?: AutoCharter["budget"];
	checkTimeoutSec?: number;
	/** Pipeline snapshot the planner must preserve verbatim in the charter. */
	requiredPipeline?: AutoPipeline;
}

export type ReviewLayerInput = AuditPromptInput;

export interface ContractExtractContext {
	budgetDefaults?: AutoBudget;
	requiredPipeline?: AutoPipeline;
}

export function maxAttemptsForContract(contract: string): number {
	return contract === "review" ? 2 : 1;
}

export function contractTextFor(contract: string): string {
	if (contract === "plan") return DRAFT_CONTRACT;
	if (contract === "execute") return EXECUTOR_CONTRACT;
	if (contract === "review") return AUDITOR_CONTRACT;
	return "";
}

function appendGuidance(prompt: string, focus?: string, promptAppend?: string): string {
	const extra: string[] = [];
	if (focus) extra.push("## 本次关注点（重点核查这一面，其它方面简要带过）", focus);
	if (promptAppend) extra.push("## 额外要求", promptAppend);
	if (extra.length === 0) return prompt;
	return `${prompt}\n\n${extra.join("\n\n")}`;
}

export function buildLayerPrompt(args: {
	contract: string;
	slotId: AutoLayerSlotId;
	input: unknown;
	feedback?: string | null;
	focus?: string;
	promptAppend?: string;
}): string {
	const { contract, input } = args;
	if (contract === "plan") {
		const plan = input as PlanLayerInput;
		let prompt = buildDraftPrompt({
			goal: plan.goal,
			docPaths: plan.docPaths,
			attempt: plan.attempt,
			previousErrors: plan.previousErrors,
			...(plan.budgetDefaults ? { budgetDefaults: plan.budgetDefaults } : {}),
			...(plan.checkTimeoutSec !== undefined ? { checkTimeoutSec: plan.checkTimeoutSec } : {}),
		});
		if (plan.requiredPipeline) {
			prompt += `\n\n## 层编排（用户已配置，起草时必须保留）\n宿主会把下面这份固定 \`pipeline\` 原样写入你的章程；你无需分析或改动它，只需按正常格式输出其余字段（也可一并抄回）：\n\`\`\`json\n${JSON.stringify(plan.requiredPipeline)}\n\`\`\``;
		}
		if (args.feedback) prompt += `\n\n## 上一次输出不合格，请修正\n${args.feedback}`;
		return appendGuidance(prompt, args.focus, args.promptAppend);
	}
	if (contract === "review") {
		const review = input as ReviewLayerInput;
		const prompt = buildAuditPrompt({ ...review, ...(args.feedback ? { previousInvalid: args.feedback } : {}) });
		return appendGuidance(prompt, args.focus, args.promptAppend);
	}
	return "";
}

/** Anchored evidence formats accepted on review concerns (plus bare charter check ids). */
const ANCHOR_PATTERN = /^(?:check:.+|session:.+|commit:[0-9a-fA-F]{7,40}|diff:.+|[^\s:]+:\d+|entire:[A-Za-z0-9_-]+|[^\s:]+)$/;

export function isValidEvidenceAnchor(evidence: string): boolean {
	const value = evidence.trim();
	if (!value || value.length > 500) return false;
	if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(value)) return true; // bare check id
	return ANCHOR_PATTERN.test(value) && !/\s/.test(value);
}

const CONCERN_KINDS = ["bug", "missing", "scope", "risk", "boundary"] as const;

/** Strict review verdict parser: existing audit shape + anchored evidence + optional advisory fields. */
export function parseReviewVerdict(raw: unknown): { ok: true; value: AutoAuditResult } | { ok: false; reason: string } {
	const base = parseAuditResult(raw);
	if (!base) {
		return {
			ok: false,
			reason: "输出不是合法的审阅 JSON（需要 verdict 与 summary；not_met / needs_human 必须带 concerns，且每条 concern 有非空 item 与 evidence）",
		};
	}
	const obj = raw as Record<string, unknown>;
	const rawConcerns = Array.isArray(obj.concerns) ? obj.concerns : [];
	const concerns: AutoAuditConcern[] = [];
	for (let index = 0; index < base.concerns.length; index++) {
		const concern = base.concerns[index]!;
		if (!isValidEvidenceAnchor(concern.evidence)) {
			return {
				ok: false,
				reason: `证据锚点不合格："${concern.evidence}"（需 path:行 / check:<id> / commit:<sha> / diff:<path> / session:<id> 或检查 id）`,
			};
		}
		const rawKind = rawConcerns[index] && typeof rawConcerns[index] === "object" ? (rawConcerns[index] as Record<string, unknown>).kind : undefined;
		const kind = typeof rawKind === "string" && (CONCERN_KINDS as readonly string[]).includes(rawKind) ? (rawKind as AutoAuditConcern["kind"]) : undefined;
		concerns.push({ item: concern.item, evidence: concern.evidence, ...(kind ? { kind } : {}), ...(concern.acceptanceId ? { acceptanceId: concern.acceptanceId } : {}) });
	}
	const suggestedChecks: AutoSuggestedCheck[] = [];
	if (Array.isArray(obj.suggestedChecks)) {
		for (const item of obj.suggestedChecks.slice(0, 6)) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const desc = typeof rec.desc === "string" ? rec.desc.trim() : "";
			const rationale = typeof rec.rationale === "string" ? rec.rationale.trim() : "";
			if (desc && rationale) suggestedChecks.push({ desc: desc.slice(0, 500), rationale: rationale.slice(0, 600) });
		}
	}
	// Structured amendment proposal: complete replacement checks (same ids) + extra constraints.
	// Shape-validated here; the host validates them against the current charter before offering an option.
	const suggestedCheckChanges: AutoCheck[] = [];
	if (Array.isArray(obj.suggestedCheckChanges)) {
		for (const item of obj.suggestedCheckChanges.slice(0, 8)) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.id !== "string" || !rec.id.trim() || typeof rec.desc !== "string" || !rec.desc.trim()) continue;
			if (rec.cmd === undefined && rec.expect === undefined && rec.metric === undefined) continue;
			suggestedCheckChanges.push(rec as unknown as AutoCheck);
		}
	}
	const constraintsAdd: string[] = [];
	if (Array.isArray(obj.constraintsAdd)) {
		for (const item of obj.constraintsAdd.slice(0, 8)) {
			if (typeof item !== "string") continue;
			const text = item.trim();
			if (text) constraintsAdd.push(text.slice(0, 1000));
		}
	}
	return {
		ok: true,
		value: {
			...base,
			concerns,
			...(suggestedChecks.length > 0 ? { suggestedChecks } : {}),
			...(suggestedCheckChanges.length > 0 ? { suggestedCheckChanges } : {}),
			...(constraintsAdd.length > 0 ? { constraintsAdd } : {}),
		},
	};
}

export function extractLayerOutput(
	contract: string,
	rawText: string,
	ctx: ContractExtractContext = {},
): { ok: true; value: AutoAuditResult | AutoCharter } | { ok: false; reason: string } {
	const parsed = extractJsonObject(rawText);
	if (contract === "plan") {
		if (!parsed) return { ok: false, reason: "输出不是合法 JSON 对象" };
		const validation = validateAutoCharter(parsed, ctx.budgetDefaults);
		if (!validation.ok) return { ok: false, reason: `章程校验失败：${validation.errors.join("；")}` };
		const charter = validation.charter;
		if (ctx.requiredPipeline) charter.pipeline = ctx.requiredPipeline;
		return { ok: true, value: charter };
	}
	if (contract === "review") {
		if (!parsed) return { ok: false, reason: "输出不是合法 JSON 对象" };
		return parseReviewVerdict(parsed);
	}
	return { ok: false, reason: `契约 ${contract} 不支持模型输出解析` };
}

/** Normalize a charter pipeline field for storage/display (returns full canonical pipeline when valid). */
export function normalizeCharterPipeline(raw: unknown): { pipeline?: AutoPipeline; issues: PipelineIssue[] } {
	if (raw === undefined || raw === null) return { issues: [] };
	const prepared = compileAutoPipeline(raw);
	if (prepared.issues.length > 0) return { issues: prepared.issues };
	return { pipeline: prepared.pipeline, issues: [] };
}
