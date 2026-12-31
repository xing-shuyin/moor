import { storageKey } from "../../app-identity";
import { useEffect, useState } from "react";
import type { InteractionView, QuestionAnswers, QuestionItem } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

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
	const { t } = useI18n();
	const approval = interaction.approval;
	if (!approval) return null;
	return (
		<div className="question-card approval-card" role="alertdialog" aria-label={t("chat.approval.ariaLabel")}>
			<div className="question-card-head approval-head">
				<Icon name="help" size={14} />
				<span className="question-card-title">{t("chat.approval.title")}</span>
				<span className="badge amber mono">{approval.tool}</span>
				<span className="question-card-count">{t("chat.approval.dangerTag")}</span>
				<span className="spacer" />
				<button
					type="button"
					className="icon-btn sm"
					data-tip={t("chat.approval.deny")}
					aria-label={t("chat.approval.deny")}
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
					{t("chat.approval.hint")}
				</div>
			</div>
			<div className="question-card-actions">
				<span className="hint">{t("chat.approval.fromTool", { tool: approval.tool })}</span>
				<span className="spacer" />
				<button type="button" className="btn sm" disabled={submitting} onClick={() => onDecide(false)}>
					<Icon name="x" size={11} /> {t("chat.approval.deny")}
				</button>
				<button type="button" className="btn sm primary" disabled={submitting} onClick={() => onDecide(true)}>
					<Icon name={submitting ? "spinner" : "check"} size={11} className={submitting ? "spin" : undefined} /> {t("chat.approval.approveAndRun")}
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
	const { t } = useI18n();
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
			setError(t("chat.question.validationRequired"));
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
		<div className={`q-dialog${collapsedView ? " collapsed" : ""}${embedded ? " embedded" : ""}`} role="dialog" aria-label={t("chat.question.ariaLabel")}>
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
								aria-label={t("chat.question.prev")}
								data-tip={t("chat.question.prev")}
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
								aria-label={t("chat.question.nextQuestion")}
								data-tip={t("chat.question.nextQuestion")}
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
								aria-label={collapsedView ? t("chat.question.expandQuestion") : t("chat.question.collapseQuestion")}
								data-tip={collapsedView ? t("chat.common.expand") : t("chat.common.collapse")}
								data-tip-align="end"
								onClick={() => setCollapsed((value) => !value)}
							>
								<Icon name={collapsedView ? "chevron-up" : "chevron-down"} size={14} />
							</button>
							<button
								type="button"
								className="q-icon-btn"
								aria-label={t("chat.question.cancelQuestion")}
								data-tip={t("chat.common.cancel")}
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
							<span className="q-header-tag subtle">{t("chat.question.multiSelect")}</span>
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
											<span className="q-key" title={t("chat.question.shortcut", { num: index + 1 })}>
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
										placeholder={options.length > 0 ? t("chat.question.otherPlaceholder") : t("chat.question.inputPlaceholder")}
										aria-label={t("chat.question.otherAriaLabel")}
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
							{t("chat.common.cancel")}
						</button>
						<label className="q-auto-submit" title={t("chat.question.autoSubmitTip")}>
							<input type="checkbox" checked={autoSubmitLast} onChange={(e) => toggleAutoSubmit(e.target.checked)} />
							<span>{t("chat.question.autoSubmitLabel")}</span>
						</label>
						<button type="button" className="q-foot-skip" disabled={submitting} onClick={skipQuestion}>
							{t("chat.question.skip")}
						</button>
						<button
							type="button"
							className="q-next"
							disabled={submitting || !answered(q, draft)}
							onClick={goNext}
						>
							<span>{submitting ? t("chat.question.submitting") : last ? t("chat.common.submit") : t("chat.question.nextStep")}</span>
							{submitting ? <Icon name="spinner" size={12} className="spin" /> : <Icon name="arrow-right" size={12} />}
						</button>
					</div>
				</>
			)}
		</div>
	);
}
