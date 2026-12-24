import type { AutoLayerNode, AutoPipeline } from "@app/protocol";

/**
 * Baseline v1 layer pipeline compiler (pure, no IO, no business knowledge).
 * A pipeline is a node per fixed host slot; there are no edges and no composition operators yet.
 * Capability metadata supplied by the layer registry drives validation, so unsupported shapes are
 * rejected with a path-qualified message before a run is created.
 */

export interface PipelineIssue {
	path: string;
	message: string;
}

export interface ContractCaps {
	/** Contract has a model adapter → `model` leaves are valid. */
	model: boolean;
	/** Reserved for the target architecture (multi-model combine / rule merge); unused by baseline validation. */
	combine: boolean;
	rule: boolean;
	policies: readonly string[];
	defaultPolicy?: string;
}

export interface SlotCaps {
	id: string;
	contract: string;
	editable: boolean;
	skippable: boolean;
	effects: "none" | "workspace-write";
	defaultNode: AutoLayerNode;
	hostImpls: readonly string[];
}

export interface PipelineCaps {
	slots: Record<string, SlotCaps>;
	contracts: Record<string, ContractCaps>;
}

export interface PipelineLimits {
	maxFocusChars: number;
	maxPromptAppendChars: number;
	maxTimeoutMin: number;
}

export const PIPELINE_LIMITS: PipelineLimits = {
	maxFocusChars: 500,
	maxPromptAppendChars: 2000,
	maxTimeoutMin: 240,
};

export interface PreparedPipeline {
	/** Only the slots explicitly present in the input (normalized). */
	defined: Partial<AutoPipeline>;
	/** Every known slot with defaults filled in. */
	resolved: Record<string, AutoLayerNode>;
	/** Canonical pipeline (all slots present). */
	pipeline: AutoPipeline;
	issues: PipelineIssue[];
}

const DEFERRED_KINDS = new Set(["panel", "combine", "adaptive", "fallback"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed ? trimmed : null;
}

function checkKeys(raw: Record<string, unknown>, allowed: readonly string[], path: string, issues: PipelineIssue[]): void {
	for (const key of Object.keys(raw)) {
		if (!allowed.includes(key)) issues.push({ path: `${path}.${key}`, message: `未知字段 "${key}"` });
	}
}

function normalizeModelNode(raw: Record<string, unknown>, path: string, issues: PipelineIssue[]): AutoLayerNode {
	checkKeys(raw, ["kind", "model", "thinkingLevel", "focus", "promptAppend", "timeoutMin"], path, issues);
	const out: Extract<AutoLayerNode, { kind: "model" }> = { kind: "model" };
	const model = cleanString(raw.model);
	if (model !== null) {
		if (model.length > 200) issues.push({ path: `${path}.model`, message: "model 不能超过 200 字符" });
		else out.model = model;
	} else if (raw.model !== undefined && raw.model !== null) {
		issues.push({ path: `${path}.model`, message: "model 必须是非空字符串" });
	}
	const thinking = cleanString(raw.thinkingLevel);
	if (thinking !== null) out.thinkingLevel = thinking.slice(0, 40);
	else if (raw.thinkingLevel !== undefined && raw.thinkingLevel !== null) {
		issues.push({ path: `${path}.thinkingLevel`, message: "thinkingLevel 必须是字符串" });
	}
	const focus = cleanString(raw.focus);
	if (focus !== null) {
		if (focus.length > PIPELINE_LIMITS.maxFocusChars) {
			issues.push({ path: `${path}.focus`, message: `focus 不能超过 ${PIPELINE_LIMITS.maxFocusChars} 字符` });
		} else out.focus = focus;
	} else if (raw.focus !== undefined && raw.focus !== null && raw.focus !== "") {
		issues.push({ path: `${path}.focus`, message: "focus 必须是字符串" });
	}
	const append = cleanString(raw.promptAppend);
	if (append !== null) {
		if (append.length > PIPELINE_LIMITS.maxPromptAppendChars) {
			issues.push({ path: `${path}.promptAppend`, message: `promptAppend 不能超过 ${PIPELINE_LIMITS.maxPromptAppendChars} 字符` });
		} else out.promptAppend = append;
	} else if (raw.promptAppend !== undefined && raw.promptAppend !== null && raw.promptAppend !== "") {
		issues.push({ path: `${path}.promptAppend`, message: "promptAppend 必须是字符串" });
	}
	if (raw.timeoutMin !== undefined && raw.timeoutMin !== null) {
		if (typeof raw.timeoutMin !== "number" || !Number.isFinite(raw.timeoutMin) || raw.timeoutMin < 1 || raw.timeoutMin > PIPELINE_LIMITS.maxTimeoutMin) {
			issues.push({ path: `${path}.timeoutMin`, message: `timeoutMin 必须是 1–${PIPELINE_LIMITS.maxTimeoutMin} 的数字` });
		} else {
			out.timeoutMin = Math.round(raw.timeoutMin);
		}
	}
	return out;
}

function normalizeNode(raw: unknown, path: string, issues: PipelineIssue[]): AutoLayerNode | null {
	if (typeof raw === "string") {
		const model = raw.trim();
		if (!model) {
			issues.push({ path, message: "模型 id 不能为空" });
			return null;
		}
		if (model.length > 200) {
			issues.push({ path, message: "model 不能超过 200 字符" });
			return null;
		}
		return { kind: "model", model };
	}
	if (!isRecord(raw)) {
		issues.push({ path, message: "节点必须是对象（或模型 id 字符串简写）" });
		return null;
	}
	const kind = raw.kind;
	if (kind === "model") return normalizeModelNode(raw, path, issues);
	if (kind === "host") {
		checkKeys(raw, ["kind", "impl"], path, issues);
		const impl = cleanString(raw.impl);
		if (!impl) {
			issues.push({ path: `${path}.impl`, message: 'host 节点必须提供 impl（如 "checks" / "mutation" / "report"）' });
			return { kind: "host", impl: "" };
		}
		return { kind: "host", impl: impl.slice(0, 60) };
	}
	if (kind === "skip") {
		checkKeys(raw, ["kind"], path, issues);
		return { kind: "skip" };
	}
	if (typeof kind === "string" && DEFERRED_KINDS.has(kind)) {
		issues.push({ path: `${path}.kind`, message: `首期固定 pipeline 未启用 ${kind} 节点（后置到目标架构 Phase 3）` });
		return null;
	}
	issues.push({ path: `${path}.kind`, message: `未知节点类型 ${JSON.stringify(kind)}（首期只支持 model / host / skip）` });
	return null;
}

function validateNode(node: AutoLayerNode, slot: SlotCaps, contract: ContractCaps | undefined, path: string, issues: PipelineIssue[]): void {
	if (!contract) {
		issues.push({ path, message: `槽位 ${slot.id} 引用了未注册的契约 ${slot.contract}` });
		return;
	}
	if (node.kind === "model") {
		if (!contract.model) issues.push({ path, message: "该层由宿主实现（契约不可由模型完成），不能用 model 节点" });
		return;
	}
	if (node.kind === "host") {
		if (slot.hostImpls.length === 0) issues.push({ path, message: "该层只能由 model / skip 节点实现，不支持 host 节点" });
		else if (!slot.hostImpls.includes(node.impl)) {
			issues.push({ path: `${path}.impl`, message: `该层不支持宿主实现 "${node.impl}"（可用：${slot.hostImpls.join(" / ")}）` });
		} else if (contract.model && slot.editable) {
			// Host-only slots carry hostImpls; model-able slots never do in the baseline registry.
			issues.push({ path, message: "该层不支持 host 节点，请使用 model" });
		}
		return;
	}
	if (node.kind === "skip") {
		if (!slot.skippable) issues.push({ path, message: "该层不可跳过（skip 仅用于可跳过的审阅/终审层）" });
	}
}

/**
 * Normalize + validate a raw pipeline against capability metadata.
 * Missing slots resolve to their default node; unknown fields / unsupported compositions are reported with paths.
 */
export function preparePipeline(raw: unknown, caps: PipelineCaps): PreparedPipeline {
	const issues: PipelineIssue[] = [];
	const defined: Partial<AutoPipeline> = {};
	const resolved: Record<string, AutoLayerNode> = {};
	for (const [id, slot] of Object.entries(caps.slots)) resolved[id] = slot.defaultNode;
	if (raw !== undefined && raw !== null) {
		if (!isRecord(raw)) {
			issues.push({ path: "pipeline", message: "pipeline 必须是对象（按槽位 id 配置节点）" });
		} else {
			for (const key of Object.keys(raw)) {
				if (!Object.prototype.hasOwnProperty.call(caps.slots, key)) {
					issues.push({ path: `pipeline.${key}`, message: `未知槽位 "${key}"（可用：${Object.keys(caps.slots).join(" / ")}）` });
				}
			}
			for (const [id, slot] of Object.entries(caps.slots)) {
				if (!Object.prototype.hasOwnProperty.call(raw, id) || raw[id] === undefined) continue;
				const path = `pipeline.${id}`;
				const normalized = normalizeNode(raw[id], path, issues);
				if (normalized) {
					defined[id as keyof AutoPipeline] = normalized as never;
					resolved[id] = normalized;
				}
			}
		}
	}
	for (const [id, slot] of Object.entries(caps.slots)) {
		const node = resolved[id]!;
		validateNode(node, { ...slot, id }, caps.contracts[slot.contract], `pipeline.${id}`, issues);
	}
	return { defined, resolved, pipeline: { ...resolved } as AutoPipeline, issues };
}
