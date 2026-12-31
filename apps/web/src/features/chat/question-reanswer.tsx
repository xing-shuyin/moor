import { createContext, useContext, useState } from "react";
import type { InteractionView, QuestionAnswers, QuestionItem } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { QuestionCard } from "./QuestionCard";
import { useI18n } from "../../i18n";

/**
 * 重答问卷（`question` 工具调用）的宿主能力：由 ChatView 提供，深层问卷卡片读它发起请求。
 * 只读转录视图（子代理 / 自动模式会话查看器）不提供 → 按钮不渲染。
 */
export interface QuestionReanswerApi {
	/** 替换这次问卷回答，并从这一题开始重新生成后续内容。 */
	reanswer: (callId: string, answers: QuestionAnswers) => Promise<void>;
	/** 回合进行中不允许重答（与「编辑并重问」一致）。 */
	disabled?: boolean;
}

export const ChatQuestionReanswerContext = createContext<QuestionReanswerApi | null>(null);

/**
 * 「重答问卷」入口：出现在已结束（回答过 / 跳过过）的问卷卡片里。
 * 点开就是同一个问卷向导（复用 `QuestionCard`），旧答案已预填；提交后由宿主重放并续跑。
 */
export function QuestionReanswerControl({
	callId,
	questions,
	answers,
}: {
	callId: string;
	questions: QuestionItem[];
	answers: QuestionAnswers | null;
}) {
	const { t } = useI18n();
	const api = useContext(ChatQuestionReanswerContext);
	const [editing, setEditing] = useState(false);
	const [submitting, setSubmitting] = useState(false);

	if (!api || questions.length === 0) return null;

	if (!editing) {
		return (
			<button
				type="button"
				className="qa-reanswer"
				disabled={api.disabled}
				title={t("chat.reanswer.tip")}
				onClick={(event) => {
					event.stopPropagation();
					setEditing(true);
				}}
			>
				<Icon name="edit" size={11} /> {t("chat.reanswer.label")}
			</button>
		);
	}

	const interaction: InteractionView = {
		id: `reanswer-${callId}`,
		conversationId: "",
		callId,
		kind: "question",
		status: "pending",
		questions,
		createdAt: 0,
	};

	return (
		<div className="qa-reanswer-open" onClick={(event) => event.stopPropagation()}>
			<QuestionCard
				interaction={interaction}
				submitting={submitting}
				initialAnswers={answers ?? undefined}
				onSubmit={(next) => {
					if (submitting) return;
					setSubmitting(true);
					void api
						.reanswer(callId, next)
						.catch(() => {})
						.finally(() => {
							setSubmitting(false);
							setEditing(false);
						});
				}}
				onSkip={() => setEditing(false)}
			/>
		</div>
	);
}
