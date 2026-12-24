import type { AutoCharter } from "@app/protocol";
import { checkFilePaths, extractCommandFiles } from "./charter.js";
import { baselinePolicyOf, checkKindOf } from "./check-kind.js";
import { matchesVerificationPattern, normalizeVerificationInput } from "./acceptance.js";

/**
 * Charter consistency compiler (pure, zero IO).
 *
 * Catches contradictions between the declarative charter and the host process before a run starts:
 * - a goal/brief/acceptance/constraint that asks the executor to edit a file the host freezes;
 * - a host-owned acceptance artifact that asserts equality between a frozen constant and a mutable
 *   measurement (a self-referential "ratchet" exam that cannot be satisfied without tampering);
 * - contradictory check policies (e.g. mutation required on a structural/metric check).
 *
 * Errors block drafting/confirmation/edits (`validateAutoCharter`); warnings are advisory lint.
 */

export interface CharterConsistencyReport {
	errors: string[];
	warnings: string[];
}

const EDIT_VERB_RE =
	/(?:修改|更新|收紧|调低|下调|调整|删除|删掉|移除|重写|改写|编辑|替换|降低|拆分|迁移|写入|补齐|新增|补充|同步|改小|改到|改为|压低|缩减|瘦身|调小|调低到|\b(?:edit|modify|update|change|tighten|lower|reduce|delete|remove|rewrite|shrink|rename|adjust|bump)\b)/i;

const NEGATION_PREFIX_RE =
	/(?:不要|不得|禁止|不能|不可|勿|避免|无需|不需要|不用|不改|不动|不修改|不更新|don't|do not|never|without|must not)\s*$/i;

function pathCandidates(path: string): string[] {
	const out = [path];
	const base = path.split("/").pop() ?? "";
	if (base && base.length >= 8 && base.includes(".")) out.push(base);
	return out;
}

function mentionsEditOfPath(text: string, path: string): boolean {
	const verbGlobal = new RegExp(EDIT_VERB_RE.source, "gi");
	for (const candidate of pathCandidates(path)) {
		let from = 0;
		for (;;) {
			const at = text.indexOf(candidate, from);
			if (at < 0) break;
			from = at + candidate.length;
			// Verb before the path in the same clause (e.g. "修改 check.mjs").
			const beforeClause = text.slice(Math.max(0, at - 24), at).split(/[，,。；;\n]/).pop() ?? "";
			const beforeMatches = [...beforeClause.matchAll(verbGlobal)];
			if (beforeMatches.length > 0) {
				const last = beforeMatches[beforeMatches.length - 1]!;
				const prefix = beforeClause.slice(0, last.index ?? 0).slice(-8);
				if (!NEGATION_PREFIX_RE.test(prefix)) return true;
			}
			// Verb after the path in the same clause (e.g. "把 check.mjs 改成 …"); stop at punctuation.
			const afterClause = text.slice(at + candidate.length, at + candidate.length + 30).split(/[，,。；;\n]/)[0] ?? "";
			const afterMatch = new RegExp(EDIT_VERB_RE.source, "i").exec(afterClause);
			if (afterMatch) {
				const prefix = afterClause.slice(0, afterMatch.index).slice(-8);
				if (!NEGATION_PREFIX_RE.test(prefix)) return true;
			}
		}
	}
	return false;
}

/** Which of the given frozen paths does this text ask to edit? (used by chaining pre-checks) */
export function textRequiresEditingFrozen(text: string, frozenPaths: readonly string[]): string[] {
	return frozenPaths.filter((path) => mentionsEditOfPath(text, path));
}

function textSections(charter: AutoCharter): Array<{ label: string; text: string }> {
	const out: Array<{ label: string; text: string }> = [];
	out.push({ label: "goal", text: charter.goal });
	charter.constraints.forEach((c, i) => out.push({ label: `constraints[${i}]`, text: c }));
	(charter.requirements ?? []).forEach((r, i) => out.push({ label: `requirements[${r.id ?? i}]`, text: r.text }));
	charter.milestones.forEach((m, mi) => {
		out.push({ label: `milestones[${mi}](${m.id}).brief`, text: m.brief });
		(m.acceptance ?? []).forEach((a, ai) => {
			out.push({ label: `milestones[${mi}](${m.id}).acceptance[${ai}](${a.id}).statement`, text: a.statement });
		});
	});
	return out;
}

/** Files the host will freeze at confirmation (check inputs minus metric checks; freeze policies honored). */
export function immutableCandidatePaths(charter: AutoCharter): string[] {
	const out = new Set<string>();
	for (const check of charter.checks) {
		const freeze = check.freeze ?? "immutable";
		if (freeze !== "immutable") continue;
		for (const path of checkFilePaths(check)) out.add(path);
		for (const path of extractCommandFiles(check.cmd ?? "")) out.add(path);
	}
	return [...out].sort();
}

/**
 * Paths referenced by review-on-change / mutable checks that must NOT be frozen by the host
 * (not covered by immutable checks, acceptance bundle files, or verificationInputs patterns).
 */
export function reviewOnChangePaths(charter: AutoCharter): string[] {
	const out = new Set<string>();
	for (const check of charter.checks) {
		if ((check.freeze ?? "immutable") === "immutable") continue;
		for (const path of checkFilePaths(check)) out.add(path);
	}
	for (const check of charter.checks) {
		if ((check.freeze ?? "immutable") !== "immutable") continue;
		for (const path of checkFilePaths(check)) out.delete(path);
	}
	for (const file of charter.acceptanceFiles ?? []) out.delete(file.path);
	const patterns = (charter.verificationInputs ?? []).map(normalizeVerificationInput).filter((p): p is string => p !== null);
	for (const path of [...out]) {
		if (patterns.some((pattern) => matchesVerificationPattern(path, pattern))) out.delete(path);
	}
	return [...out].sort();
}

/** Heuristic: a host-owned acceptance artifact that ties a frozen constant to a mutable measurement. */
export function looksLikeFrozenRatchetExam(content: string, frozenPaths: readonly string[]): boolean {
	const hasAssertion = /(?:expect\s*\(|\.toBe\s*\(|\.toEqual\s*\(|assert\.)/.test(content);
	if (!hasAssertion) return false;
	const readsFiles = /(?:readFileSync|readFile\s*\(|readdirSync|\.split\s*\()/.test(content);
	if (!readsFiles) return false;
	const ratchetSignal = /(?:ratchet|棘轮|_MAX\b|guardConst|guardFile|BASELINE|行数|line\s*count|lineCount)/i.test(content);
	if (!ratchetSignal) return false;
	// Strongest signal: it explicitly reads one of the frozen guard/test files.
	for (const path of frozenPaths) {
		const base = path.split("/").pop() ?? path;
		if (base && content.includes(base)) return true;
	}
	// Generic: assertions comparing line counts/constants to measurements.
	return /(?:lineCount|line\s*count|lines?\b|行数)/i.test(content) && /(?:toBe|toEqual|===|==)/.test(content);
}

export function lintCharterConsistency(charter: AutoCharter): CharterConsistencyReport {
	const errors: string[] = [];
	const warnings: string[] = [];
	const frozenPaths = immutableCandidatePaths(charter);
	const frozenSet = new Set(frozenPaths);

	// 1. Plan/contract text asks to edit a frozen path.
	for (const section of textSections(charter)) {
		for (const path of frozenPaths) {
			if (!mentionsEditOfPath(section.text, path)) continue;
			const check = charter.checks.find((c) => checkFilePaths(c).includes(path) || extractCommandFiles(c.cmd ?? "").includes(path));
			const hint = check
				? `检查 ${check.id} 的输入被宿主冻结。请改用宿主度量检查（metric: file-lines/glob-lines）、把该检查标为 freeze:"review-on-change"（仅适用于仓库自带回归/守卫测试），或从交付物中移除对它的修改`
				: `请改用宿主度量检查（metric）或显式声明 freeze 策略`;
			errors.push(`一致性冲突：${section.label} 要求修改被冻结的检查输入文件 "${path}"；${hint}`);
		}
	}

	// 2. Host-owned acceptance artifact is a self-referential ratchet exam.
	for (const file of charter.acceptanceFiles ?? []) {
		if (!looksLikeFrozenRatchetExam(file.content, frozenPaths)) continue;
		const ref = frozenPaths.find((p) => file.content.includes(p.split("/").pop() ?? p));
		errors.push(
			`一致性冲突：验收工件 "${file.path}" 疑似把${ref ? `冻结文件 "${ref}" 的常量` : "冻结常量"}与可变实现的实测值做等值断言（棘轮/行数）；宿主验收工件确认后不可改，这类度量必须改用宿主 metric 检查（如 {"type":"file-lines","path":"...","op":"le","value":N}），而不是放进 acceptanceFiles`,
		);
	}

	// 3. Contradictory check policies.
	for (const check of charter.checks) {
		const kind = checkKindOf(check);
		if (check.mutationPolicy === "required" && (kind === "structural" || kind === "metric")) {
			errors.push(`一致性冲突：检查 ${check.id} 是 ${kind} 类型，不能要求 mutationPolicy:"required"（变异反证只适用于行为验收检查）`);
		}
		if (check.kind === "metric" && !check.metric) {
			errors.push(`一致性冲突：检查 ${check.id} 声明 kind:"metric" 但缺少 metric 定义`);
		}
		if (check.kind === "structural" && baselinePolicyOf(check) === "red-to-green" && !check.baselinePolicy) {
			warnings.push(`检查 ${check.id} 是结构检查但未声明 baselinePolicy（默认按 keep-green 处理；若任务就是修复该基线失败请显式声明 baselinePolicy:"red-to-green"）`);
		}
	}

	// 3b. Pipeline gates must not skip review when a milestone relies on reviewer judgement.
	if (charter.pipeline?.review && charter.pipeline.review.kind === "skip") {
		for (const milestone of charter.milestones) {
			const reviewOnly = (milestone.acceptance ?? []).filter((a) => a.reviewOnly);
			if (reviewOnly.length > 0) {
				errors.push(
					`一致性冲突：pipeline.review 为 skip，但阶段 ${milestone.id} 有 reviewOnly 验收项（${reviewOnly.map((a) => a.id).join(", ")}）需要审阅判断；请恢复 review 模型或改为机械检查`,
				);
			}
		}
	}

	// 4. Advisory: acceptance artifacts / verification inputs overlap frozen paths in surprising ways.
	for (const path of charter.verificationInputs ?? []) {
		if (path.includes("*") || path.endsWith("/")) continue;
		if (frozenSet.has(path) && (charter.acceptanceFiles ?? []).some((f) => f.path === path)) {
			warnings.push(`verificationInputs 中的 "${path}" 同时也是 acceptanceFiles 工件（bundle 优先）`);
		}
	}

	return { errors, warnings };
}
