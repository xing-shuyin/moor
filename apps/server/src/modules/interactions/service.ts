import type {
	ApprovalRequest,
	InteractionRespondInput,
	InteractionView,
	QuestionAnswers,
	QuestionItem,
} from "@app/protocol";
import type { EventBus } from "../../infra/events.js";
import { newId } from "../../infra/ids.js";
import { notFound } from "../../infra/errors.js";

export const HEADLESS_QUESTION_REASON =
	"No interactive user is available in this automated run. Do not ask questions here — make a reasonable assumption or finish and explain what decision the user needs to make.";

export const HEADLESS_APPROVAL_REASON =
	"Automated runs cannot ask the user for approval, so risky operations are blocked here. Use a safe alternative or finish and explain what needs to be run interactively.";

export interface AskQuestionInput {
	readonly conversationId: string;
	readonly callId: string;
	readonly questions: readonly QuestionItem[];
	readonly signal: AbortSignal;
	/** False for scheduled/automated turns where nobody can answer. */
	readonly interactive: boolean;
}

export interface AskQuestionOutcome {
	readonly answers: QuestionAnswers;
	readonly cancelled?: boolean;
	readonly reason?: string;
	readonly interactionId: string;
}

export interface ApprovalInput {
	readonly conversationId: string;
	readonly callId: string;
	readonly approval: ApprovalRequest;
	readonly signal: AbortSignal;
	readonly interactive: boolean;
}

export interface ApprovalOutcome {
	readonly approved: boolean;
	readonly reason?: string;
	readonly interactionId: string;
}

interface PendingEntry {
	view: InteractionView;
	settleQuestion(outcome: AskQuestionOutcome): void;
	settleApproval(outcome: ApprovalOutcome): void;
}

function cloneQuestions(questions: readonly QuestionItem[]): QuestionItem[] {
	return questions.map((q) => ({
		id: q.id,
		question: q.question,
		...(q.options ? { options: q.options.map((o) => ({ label: o.label })) } : {}),
		...(q.multiSelect ? { multiSelect: true } : {}),
		...(q.allowCustom !== undefined ? { allowCustom: q.allowCustom } : {}),
	}));
}

function cloneView(view: InteractionView): InteractionView {
	return {
		...view,
		questions: cloneQuestions(view.questions),
		...(view.approval ? { approval: { ...view.approval, args: { ...view.approval.args } } } : {}),
		...(view.answers ? { answers: structuredClone(view.answers) } : {}),
	};
}

/** Keep only non-empty answers that belong to one of `ids` (unknown / blank keys are dropped). */
export function sanitizeQuestionAnswers(ids: readonly string[], raw: QuestionAnswers): QuestionAnswers {
	const out: QuestionAnswers = {};
	for (const id of ids) {
		if (!(id in raw)) continue;
		const value = raw[id];
		if (Array.isArray(value)) out[id] = value.map((v) => String(v)).filter((v) => v.length > 0);
		else if (typeof value === "string" && value.trim().length > 0) out[id] = value;
	}
	return out;
}

function sanitizeAnswers(questions: readonly QuestionItem[], raw: QuestionAnswers): QuestionAnswers {
	return sanitizeQuestionAnswers(
		questions.map((q) => q.id),
		raw,
	);
}

/**
 * Pending interactive requests:
 * - `question`: structured questions answered / skipped by the user;
 * - `approval`: risky tool calls (destructive shell commands) approved or denied before execution.
 * A tool call blocks on `ask()` / `requestApproval()` while the UI shows a card. Pending state is
 * process-local because it is bound to a live turn; the transcript keeps the tool call + result.
 */
export class InteractionService {
	private readonly pending = new Map<string, PendingEntry>();

	constructor(private readonly events: EventBus) {}

	ask(input: AskQuestionInput): Promise<AskQuestionOutcome> {
		if (!input.interactive) {
			return Promise.resolve({ answers: {}, cancelled: true, reason: HEADLESS_QUESTION_REASON, interactionId: "" });
		}
		if (input.signal.aborted) {
			return Promise.resolve({
				answers: {},
				cancelled: true,
				reason: "The turn was aborted before the user answered the question.",
				interactionId: "",
			});
		}

		const id = newId("int");
		return new Promise<AskQuestionOutcome>((resolve) => {
			const view: InteractionView = {
				id,
				conversationId: input.conversationId,
				callId: input.callId,
				kind: "question",
				status: "pending",
				questions: cloneQuestions(input.questions),
				createdAt: Date.now(),
			};
			let settled = false;

			const settleQuestion = (outcome: AskQuestionOutcome) => {
				if (settled) return;
				settled = true;
				this.pending.delete(id);
				input.signal.removeEventListener("abort", onAbort);
				const cancelled = Boolean(outcome.cancelled);
				view.status = cancelled ? "cancelled" : "answered";
				view.resolvedAt = Date.now();
				if (!cancelled) view.answers = structuredClone(outcome.answers);
				this.publish(view);
				resolve({ ...outcome, interactionId: id });
			};
			const onAbort = () =>
				settleQuestion({
					answers: {},
					cancelled: true,
					reason: "The question was cancelled because the turn was aborted.",
					interactionId: id,
				});

			input.signal.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				view,
				settleQuestion,
				settleApproval: () =>
					settleQuestion({ answers: {}, cancelled: true, reason: "The question was cancelled.", interactionId: id }),
			});
			this.publish(view);
		});
	}

	requestApproval(input: ApprovalInput): Promise<ApprovalOutcome> {
		if (!input.interactive) {
			return Promise.resolve({ approved: false, reason: HEADLESS_APPROVAL_REASON, interactionId: "" });
		}
		if (input.signal.aborted) {
			return Promise.resolve({
				approved: false,
				reason: "The operation was cancelled because the turn was aborted before approval.",
				interactionId: "",
			});
		}

		const id = newId("int");
		return new Promise<ApprovalOutcome>((resolve) => {
			const view: InteractionView = {
				id,
				conversationId: input.conversationId,
				callId: input.callId,
				kind: "approval",
				status: "pending",
				questions: [],
				approval: { ...input.approval, args: { ...input.approval.args } },
				createdAt: Date.now(),
			};
			let settled = false;

			const settleApproval = (outcome: ApprovalOutcome) => {
				if (settled) return;
				settled = true;
				this.pending.delete(id);
				input.signal.removeEventListener("abort", onAbort);
				view.status = outcome.approved ? "approved" : "denied";
				view.resolvedAt = Date.now();
				this.publish(view);
				resolve({ ...outcome, interactionId: id });
			};
			const onAbort = () =>
				settleApproval({
					approved: false,
					reason: "The approval request was cancelled because the turn was aborted.",
					interactionId: id,
				});

			input.signal.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				view,
				settleQuestion: () =>
					settleApproval({ approved: false, reason: "User cancelled the approval request.", interactionId: id }),
				settleApproval,
			});
			this.publish(view);
		});
	}

	/** Resolve a pending interaction from the UI (question answer/skip or approval approve/deny). */
	respond(id: string, input: InteractionRespondInput): InteractionView {
		const entry = this.pending.get(id);
		if (!entry) throw notFound("Pending interaction");
		if (entry.view.kind === "approval") {
			const approved = input.approve === true && input.cancel !== true;
			entry.settleApproval({
				approved,
				...(approved
					? {}
					: { reason: input.cancel ? "User cancelled the request." : "User denied the operation." }),
				interactionId: id,
			});
		} else if (input.cancel || !input.answers) {
			entry.settleQuestion({
				answers: {},
				cancelled: true,
				reason: "User skipped the question.",
				interactionId: id,
			});
		} else {
			entry.settleQuestion({
				answers: sanitizeAnswers(entry.view.questions, input.answers),
				cancelled: false,
				interactionId: id,
			});
		}
		return cloneView(entry.view);
	}

	/** Every pending interaction, oldest first (global popup mode catch-up after a reload / WS reconnect). */
	listPending(): InteractionView[] {
		return [...this.pending.values()].map((entry) => cloneView(entry.view)).sort((a, b) => a.createdAt - b.createdAt);
	}

	pendingFor(conversationId: string): InteractionView | null {
		for (const entry of this.pending.values()) {
			if (entry.view.conversationId === conversationId) return cloneView(entry.view);
		}
		return null;
	}

	/** Cancel pending interactions of a conversation that is being deleted. */
	cancelForConversation(conversationId: string, reason = "The conversation was deleted."): void {
		for (const entry of [...this.pending.values()]) {
			if (entry.view.conversationId !== conversationId) continue;
			if (entry.view.kind === "approval") entry.settleApproval({ approved: false, reason, interactionId: entry.view.id });
			else entry.settleQuestion({ answers: {}, cancelled: true, reason, interactionId: entry.view.id });
		}
	}

	/** Cancel every pending interaction (used on shutdown). */
	cancelAll(reason = "Server is shutting down."): void {
		for (const entry of [...this.pending.values()]) {
			if (entry.view.kind === "approval") entry.settleApproval({ approved: false, reason, interactionId: entry.view.id });
			else entry.settleQuestion({ answers: {}, cancelled: true, reason, interactionId: entry.view.id });
		}
	}

	private publish(view: InteractionView): void {
		this.events.publish({
			channel: "interaction",
			conversationId: view.conversationId,
			interaction: cloneView(view),
		});
	}
}
