import { storageKey } from "../../app-identity";
import { useEffect, useState } from "react";
import type { InteractionView, QuestionAnswers, QuestionItem } from "@app/protocol";
import { Icon } from "../../components/Icon";

export interface ApprovalCardProps {
	interaction: InteractionView;
	submitting?: boolean;
	onDecide: (approve: boolean) => void;
}

/**
 * Pending approval for a risky tool call (destructive shell commands): approve once or deny.
 * Rendered above the composer like the question card; the tool call stays suspended until answered.
 */
export function ApprovalCard({ interaction, submitting, onDecide }: ApprovalCardProps) {
	const approval = interaction.approval;
	if (!approval) return null;
	return (
		<div className="question-card approval-card" role="alertdialog" aria-label="需要审批">
			<div className="question-card-head approval-head">
				<Icon name="help" size={14} />
				<span className="question-card-title">需要你的审批</span>
				<span className="badge amber mono">{approval.tool}</span>
				<span className="question-card-count">危险操作</span>
				<span className="spacer" />
				<button
					type="button"
					className="icon-btn sm"
					data-tip="拒绝"
					aria-label="拒绝"
					disabled={submitting}
					onClick={() => onDecide(false)}
				>
					<Icon name="x" size={11} />
				</button>
			</div>
			<div className="approval-body">
				<div className="approval-reason">
					<Icon name="x" size={12} /> {approval.reason}
				</div>
				<pre className="approval-command">{approval.command}</pre>
				<div className="hint">
					该命令可能删除数据或影响系统。批准后只执行这一次；拒绝时模型会收到拒绝原因并继续。
				</div>
			</div>
			<div className="question-card-actions">
				<span className="hint">来自 {approval.tool} 工具调用</span>
				<span className="spacer" />
				<button type="button" className="btn sm" disabled={submitting} onClick={() => onDecide(false)}>
					<Icon name="x" size={11} /> 拒绝
				</button>
				<button type="button" className="btn sm primary" disabled={submitting} onClick={() => onDecide(true)}>
					<Icon name={submitting ? "spinner" : "check"} size={11} className={submitting ? "spin" : undefined} /> 批准并执行
				</button>
			</div>
		</div>
	);
}

export interface QuestionCardProps {
	interaction: InteractionView;
	submitting?: boolean;
	onSubmit: (answers: QuestionAnswers) => void;
	onSkip: () => void;
	/** Re-answer mode: prefill the drafts from the answers that were submitted last time. */
	initialAnswers?: QuestionAnswers;
	/**
	 * Rendered inside a host modal (global popup): the host owns the dialog shell, so the card drops its own
	 * collapse / cancel header buttons and can never collapse away the question.
	 */
	embedded?: boolean;
}

interface AnswerDraft {
	selected: string[];
	custom: string;
}

const EMPTY_DRAFT: AnswerDraft = { selected: [], custom: "" };
const AUTO_SUBMIT_KEY = storageKey("question-auto-submit-last");

/** Turn stored answers back into drafts: option labels preselect, anything else lands in the "其他" row. */
function draftsFromAnswers(questions: readonly QuestionItem[], answers?: QuestionAnswers): Record<string, AnswerDraft> {
	if (!answers) return {};
	const out: Record<string, AnswerDraft> = {};
	for (const item of questions) {
		const value = answers[item.id];
		if (value === undefined) continue;
		const values = Array.isArray(value) ? value : [value];
		const labels = new Set((item.options ?? []).map((option) => option.label));
		const selected = values.filter((value) => labels.has(value));
		const custom = item.allowCustom === false ? "" : values.filter((value) => !labels.has(value)).join("，");
		if (selected.length === 0 && custom.length === 0) continue;
		out[item.id] = { selected, custom };
	}
	return out;
}

function readAutoSubmitLast(): boolean {
	try {
		return localStorage.getItem(AUTO_SUBMIT_KEY) === "1";
	} catch {
		return false;
	}
}

/**
 * Pending `question` tool call in the original project's minimalist wizard style: one question per
 * step, numbered option rows, collapse / dismiss controls, stepper for multiple questions,
 * optional free-text "其他" row, auto-advance on single choice, optional auto-submit on the last pick.
 * The question carries only its text and its option labels — no header tag, no per-option description.
 */
export function QuestionCard({ interaction, submitting, onSubmit, onSkip, initialAnswers, embedded }: QuestionCardProps) {
	const questions = interaction.questions;
	const total = questions.length;
	const [drafts, setDrafts] = useState<Record<string, AnswerDraft>>(() => draftsFromAnswers(questions, initialAnswers));
	const [step, setStep] = useState(0);
	const [collapsed, setCollapsed] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [autoSubmitLast, setAutoSubmitLast] = useState(readAutoSubmitLast);

	// A new pending interaction (even in the same mounted card) starts fresh.
	useEffect(() => {
		setDrafts(draftsFromAnswers(questions, initialAnswers));
		setStep(0);
		setError(null);
		setCollapsed(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- reset only when the interaction identity changes
	}, [interaction.id]);

	const currentStep = Math.min(step, Math.max(0, total - 1));
	const q = questions[currentStep];

	const draftOf = (item: QuestionItem): AnswerDraft => drafts[item.id] ?? EMPTY_DRAFT;
	const isMulti = q ? q.multiSelect === true : false;
	const allowCustom = q ? q.allowCustom !== false : false;
	const options = q?.options ?? [];
	const draft = q ? draftOf(q) : EMPTY_DRAFT;
	const last = currentStep >= total - 1;
	/** Embedded (host modal) cards never collapse — the host decides whether the dialog is open. */
	const collapsedView = embedded ? false : collapsed;

	const setDraft = (item: QuestionItem, next: AnswerDraft): Record<string, AnswerDraft> => {
		const nextDrafts = { ...drafts, [item.id]: next };
		setDrafts(nextDrafts);
		setError(null);
		return nextDrafts;
	};

	const answered = (item: QuestionItem, itemDraft: AnswerDraft): boolean => {
		const customAllowed = item.allowCustom !== false;
		const custom = customAllowed ? itemDraft.custom.trim() : "";
		if (itemDraft.selected.length > 0 || custom.length > 0) return true;
		// Nothing to pick and no free-text row: treat as already answered.
		return (item.options?.length ?? 0) === 0 && !customAllowed;
	};

	const buildAnswers = (source: Record<string, AnswerDraft>): QuestionAnswers => {
		const answers: QuestionAnswers = {};
		for (const item of questions) {
			const itemDraft = source[item.id] ?? EMPTY_DRAFT;
			const custom = item.allowCustom !== false ? itemDraft.custom.trim() : "";
			if (item.multiSelect) {
				const values = [...itemDraft.selected];
				if (custom) values.push(custom);
				if (values.length > 0) answers[item.id] = values;
			} else if (custom || itemDraft.selected[0]) {
				answers[item.id] = custom || itemDraft.selected[0]!;
			}
		}
		return answers;
	};

	const submitDrafts = (source: Record<string, AnswerDraft>) => {
		onSubmit(buildAnswers(source));
	};

	const chooseOption = (item: QuestionItem, label: string) => {
		if (submitting) return;
		const itemDraft = draftOf(item);
		const multi = item.multiSelect === true;
		if (multi) {
			const selected = itemDraft.selected.includes(label)
				? itemDraft.selected.filter((value) => value !== label)
				: [...itemDraft.selected, label];
			setDraft(item, { ...itemDraft, selected });
			return;
		}
		// Single choice: clicking the active option unselects it; another option supersedes custom text.
		const deselecting = itemDraft.selected[0] === label;
		const nextDrafts = setDraft(item, { selected: deselecting ? [] : [label], custom: "" });
		if (deselecting) return;
		if (currentStep < total - 1) {
			setStep(currentStep + 1);
		} else if (autoSubmitLast && (item.options?.length ?? 0) > 0) {
			submitDrafts(nextDrafts);
		}
	};

	const changeCustom = (item: QuestionItem, value: string) => {
		const itemDraft = draftOf(item);
		setDraft(item, item.multiSelect ? { ...itemDraft, custom: value } : { selected: [], custom: value });
	};

	const toggleAutoSubmit = (checked: boolean) => {
		setAutoSubmitLast(checked);
		try {
			localStorage.setItem(AUTO_SUBMIT_KEY, checked ? "1" : "0");
		} catch {}
	};

	/** Skip the current question: move on, or submit the remaining answers when it is the last one. */
	const skipQuestion = () => {
		if (!q || submitting) return;
		const nextDrafts = setDraft(q, EMPTY_DRAFT);
		if (currentStep < total - 1) setStep(currentStep + 1);
		else submitDrafts(nextDrafts);
	};

	const goNext = () => {
		if (!q || submitting) return;
		if (!answered(q, draft)) {
			setError("请选择一个选项或填写回答，或点击「跳过」。");
			return;
		}
		if (currentStep < total - 1) {
			setStep(currentStep + 1);
		} else {
			submitDrafts(drafts);
		}
	};

	// Keyboard shortcuts like the original dialog: number keys pick options, ←/→ switch questions, Enter advances.
	useEffect(() => {
		if (collapsedView || !q) return;
		const onKey = (event: KeyboardEvent) => {
			const target = event.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			if (event.ctrlKey || event.metaKey || event.altKey) return;
			if (/^[1-9]$/.test(event.key)) {
				const index = Number(event.key) - 1;
				if (index < options.length) {
					event.preventDefault();
					chooseOption(q, options[index]!.label);
				}
				return;
			}
			if (event.key === "ArrowLeft" && currentStep > 0) {
				event.preventDefault();
				setStep(currentStep - 1);
				setError(null);
				return;
			}
			if (event.key === "ArrowRight" && currentStep < total - 1) {
				event.preventDefault();
				setStep(currentStep + 1);
				setError(null);
				return;
			}
			if (event.key === "Enter" && !(target && target.closest?.("button"))) {
				if (answered(q, draft)) {
					event.preventDefault();
					goNext();
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	if (!q) return null;
	const customActive = allowCustom && draft.custom.trim().length > 0;

	return (
		<div className={`q-dialog${collapsedView ? " collapsed" : ""}${embedded ? " embedded" : ""}`} role="dialog" aria-label="提问">
			<div className="q-head">
				<div className="q-head-main">
					<span className="q-head-icon" aria-hidden="true">
						<Icon name="help" size={16} />
						<span className="q-head-dot" />
					</span>
					{collapsedView ? (
						<button type="button" className="q-collapsed-preview" title={q.question} onClick={() => setCollapsed(false)}>
							{q.question}
						</button>
					) : (
						<div className="q-question-title">{q.question}</div>
					)}
				</div>
				<div className="q-head-actions">
					{total > 1 && !collapsedView && (
						<div className="q-stepper">
							<button
								type="button"
								className="q-step-arrow"
								disabled={currentStep === 0}
								aria-label="上一题"
								data-tip="上一题"
								onClick={() => {
									setStep(currentStep - 1);
									setError(null);
								}}
							>
								<Icon name="chevron-left" size={14} />
							</button>
							<span className="q-progress">
								{currentStep + 1} / {total}
							</span>
							<button
								type="button"
								className="q-step-arrow"
								disabled={last}
								aria-label="下一题"
								data-tip="下一题"
								onClick={() => {
									setStep(currentStep + 1);
									setError(null);
								}}
							>
								<Icon name="chevron-right" size={14} />
							</button>
						</div>
					)}
					{!embedded && (
						<>
							<button
								type="button"
								className="q-icon-btn"
								aria-label={collapsedView ? "展开提问" : "收起提问"}
								data-tip={collapsedView ? "展开" : "收起"}
								data-tip-align="end"
								onClick={() => setCollapsed((value) => !value)}
							>
								<Icon name={collapsedView ? "chevron-up" : "chevron-down"} size={14} />
							</button>
							<button
								type="button"
								className="q-icon-btn"
								aria-label="取消提问"
								data-tip="取消"
								data-tip-align="end"
								disabled={submitting}
								onClick={onSkip}
							>
								<Icon name="x" size={14} />
							</button>
						</>
					)}
				</div>
			</div>

			{!collapsedView && (
				<>
					{isMulti && (
						<div className="q-meta-row">
							<span className="q-header-tag subtle">可多选</span>
						</div>
					)}

					<div className="q-body" key={q.id}>
						<div className="q-options" role={isMulti ? "group" : "radiogroup"} aria-label={q.question}>
							{options.map((opt, index) => {
								const active = draft.selected.includes(opt.label);
								return (
									<button
										key={opt.label}
										type="button"
										className={`q-option${active ? " active" : ""}`}
										aria-pressed={active}
										disabled={submitting}
										onClick={() => chooseOption(q, opt.label)}
									>
										{index < 9 && (
											<span className="q-key" title={`快捷键 ${index + 1}`}>
												{index + 1}
											</span>
										)}
										<span className="q-opt-body">
											<span className="q-opt-label">{opt.label}</span>
										</span>
										{isMulti && (
											<span className={`q-check${active ? " active" : ""}`} aria-hidden="true">
												{active && <Icon name="check" size={11} />}
											</span>
										)}
									</button>
								);
							})}
							{allowCustom && (
								<div className={`q-other${customActive ? " active" : ""}`}>
									{options.length < 9 && <span className="q-key">{options.length + 1}</span>}
									<input
										className="q-other-input"
										placeholder={options.length > 0 ? "其他（输入自定义回答）" : "输入回答…"}
										aria-label="其他回答"
										value={draft.custom}
										disabled={submitting}
										onChange={(e) => changeCustom(q, e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing) {
												e.preventDefault();
												goNext();
											}
										}}
									/>
								</div>
							)}
						</div>
						{error && (
							<div className="q-error">
								<Icon name="x" size={11} /> {error}
							</div>
						)}
					</div>

					<div className="q-foot">
						<button type="button" className="q-foot-cancel" disabled={submitting} onClick={onSkip}>
							取消
						</button>
						<label className="q-auto-submit" title="勾选后，在最后一题点选选项会直接提交全部回答">
							<input type="checkbox" checked={autoSubmitLast} onChange={(e) => toggleAutoSubmit(e.target.checked)} />
							<span>最后一题点选后自动提交</span>
						</label>
						<button type="button" className="q-foot-skip" disabled={submitting} onClick={skipQuestion}>
							跳过
						</button>
						<button
							type="button"
							className="q-next"
							disabled={submitting || !answered(q, draft)}
							onClick={goNext}
						>
							<span>{submitting ? "提交中…" : last ? "提交" : "下一步"}</span>
							{submitting ? <Icon name="spinner" size={12} className="spin" /> : <Icon name="arrow-right" size={12} />}
						</button>
					</div>
				</>
			)}
		</div>
	);
}
