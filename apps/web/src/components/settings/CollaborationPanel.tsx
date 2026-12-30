import { Icon } from "../Icon";

export interface CollaborationPanelProps {
	subagentMaxDepth: number;
	subagentMaxSteps: number;
	onSubagentMaxStepsChange: (next: number) => void;
	onSubagentMaxDepthChange: (value: number) => void;
	subagentAutoContinue: boolean;
	onSubagentAutoContinueChange: (value: boolean) => void;
	linkCrossWorkspace: boolean;
	onLinkCrossWorkspaceChange: (value: boolean) => void;
	linkAutoContinue: boolean;
	onLinkAutoContinueChange: (value: boolean) => void;
	linkReplyAutoContinue: boolean;
	onLinkReplyAutoContinueChange: (value: boolean) => void;
	linkInterrupt: boolean;
	onLinkInterruptChange: (value: boolean) => void;
	linkProgress: boolean;
	onLinkProgressChange: (value: boolean) => void;
	query: string;
}

const MAX_DEPTH = 6;

/** Settings → 协作: subagent nesting depth, auto-continue for background agents, cross-workspace conversation links. */
export function CollaborationPanel(props: CollaborationPanelProps) {
	const {
		subagentMaxDepth,
		subagentMaxSteps,
		onSubagentMaxStepsChange,
		onSubagentMaxDepthChange,
		subagentAutoContinue,
		onSubagentAutoContinueChange,
		linkCrossWorkspace,
		onLinkCrossWorkspaceChange,
		linkAutoContinue,
		onLinkAutoContinueChange,
		linkReplyAutoContinue,
		onLinkReplyAutoContinueChange,
		linkInterrupt,
		onLinkInterruptChange,
		linkProgress,
		onLinkProgressChange,
		query,
	} = props;
	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));

	const clampDepth = (value: number) => Math.max(0, Math.min(MAX_DEPTH, Math.round(value || 0)));
	const depthChain =
		subagentMaxDepth === 0
			? "当前已禁止派发子代理（spawn_subagent 会直接报错）。"
			: `主对话(0) → ${Array.from({ length: subagentMaxDepth }, (_, i) => `子代理(${i + 1})`).join(" → ")}`;

	const toggleRow = (
		id: string,
		title: string,
		desc: string,
		checked: boolean,
		onChange: (value: boolean) => void,
	) => (
		<div className="settings-row" key={id} data-collab-row={id}>
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{title}</span>
					<span className={`badge ${checked ? "green" : ""}`}>{checked ? "已开启" : "已关闭"}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{desc}
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={checked}
					aria-label={title}
					className={`switch${checked ? " on" : ""}`}
					onClick={() => onChange(!checked)}
				/>
			</div>
		</div>
	);

	return (
		<div className="settings-panel collab-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">协作</h2>
					<span className="settings-tok">子代理 · 对话间交流</span>
				</div>
			</header>

			{depthSectionVisible(subagentMaxDepth, query, matches) && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">子代理</span>
						<span className="settings-group-meta">spawn_subagent / cancel_subagent / list_subagents / wait_subagent</span>
					</div>
					<div className="settings-rows">
						<div className="settings-row" data-collab-row="subagent-depth">
							<div className="row-main">
								<div className="row-title-line">
									<span className="row-title">子代理嵌套深度上限</span>
									<span className="badge accent">深度 {subagentMaxDepth}</span>
								</div>
								<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
									主对话可以派发子代理，子代理也可以继续派发下级子代理，最多嵌套到这一层。设为 0 表示禁止派发子代理。默认 3，修改后下一轮对话生效。
								</div>
								<div className="faint mono" style={{ fontSize: 11.5, marginTop: 4 }}>
									{depthChain}
								</div>
							</div>
							<div className="row-side">
								<div className="collab-depth-control">
									<button
										type="button"
										className="icon-btn sm"
										aria-label="减少嵌套深度"
										disabled={subagentMaxDepth <= 0}
										onClick={() => onSubagentMaxDepthChange(clampDepth(subagentMaxDepth - 1))}
									>
										<Icon name="minus" size={12} />
									</button>
									<input
										className="input collab-depth-input"
										type="number"
										min={0}
										max={MAX_DEPTH}
										step={1}
										value={subagentMaxDepth}
										aria-label="子代理嵌套深度上限"
										onChange={(e) => onSubagentMaxDepthChange(clampDepth(Number(e.target.value)))}
									/>
									<button
										type="button"
										className="icon-btn sm"
										aria-label="增加嵌套深度"
										disabled={subagentMaxDepth >= MAX_DEPTH}
										onClick={() => onSubagentMaxDepthChange(clampDepth(subagentMaxDepth + 1))}
									>
										<Icon name="plus" size={12} />
									</button>
								</div>
							</div>
						</div>
						{matches("子代理最大步数", "步数上限", "maxSteps", "subagentMaxSteps") && (
						<div className="settings-row" data-collab-row="subagent-max-steps">
							<div className="row-main">
								<div className="row-title">
									<span>子代理最大步数</span>
									<span className="badge accent">{subagentMaxSteps === 0 ? "不限" : subagentMaxSteps}</span>
								</div>
								<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
									限制单个子代理一次运行中的工具调用轮数，达到上限会被截停。默认 0 表示不限步数，让子代理自己跑完并输出结论。
								</div>
							</div>
							<div className="row-side">
								<input
									type="number"
									min={0}
									max={10000}
									step={1}
									className="input"
									style={{ width: 110 }}
									value={subagentMaxSteps}
									aria-label="子代理最大步数"
									onChange={(e) => {
										const n = Math.round(Number(e.target.value));
										onSubagentMaxStepsChange(Number.isFinite(n) ? Math.max(0, Math.min(10000, n)) : 0);
									}}
								/>
							</div>
						</div>
					)}
					{matches("自动继续", "后台子代理", "通知", "subagent", "background", "auto") &&
							toggleRow(
								"subagent-auto",
								"后台子代理完成后自动继续主对话",
								"后台子代理（background: true）结束时，把结果投入当前对话并自动发起一轮对话，让主代理据此继续推进或向用户汇报。关闭后只在输入框上方提示「待处理通知」，点击「继续对话」才会交给主代理。",
								subagentAutoContinue,
								onSubagentAutoContinueChange,
							)}
					</div>
				</section>
			)}

			{matches("对话间", "跨工作区", "对话回复", "link", "conversation", "workspace", "自动继续", "通知") && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">对话间交流</span>
						<span className="settings-group-meta">list_conversations / read_conversation / send_to_conversation / start_conversation / reply_to_conversation</span>
					</div>
					<div className="settings-rows">
						{toggleRow(
							"link-cross",
							"允许跨工作区对话交流",
							"关闭时，代理只能发现并联系同一工作区内的对话；开启后，list_conversations / read_conversation / send_to_conversation / start_conversation 可以跨项目（包括远程 SSH 项目）使用。无论开关如何，每封来信都会以「对话来信」的形式显示在目标对话里，用户始终可见。",
							linkCrossWorkspace,
							onLinkCrossWorkspaceChange,
						)}
						{toggleRow(
							"link-auto",
							"收到其他对话主动来信后自动继续对话",
							"其他对话主动发来的新消息（send_to_conversation 等）进入当前对话后，开启时会作为一轮对话让本对话处理；关闭时排队等待或手动处理。不影响自己提问收到的回信（见下一项）。",
							linkAutoContinue,
							onLinkAutoContinueChange,
						)}
						{toggleRow(
							"link-reply-auto",
							"收到我问出的问题回信后自动继续对话",
							"本对话发问（含 wait:false 或等待超时/中止后）收到的配对回信进入收件箱时，开启即自动唤醒本对话消化答案（默认开启）；关闭时只保留未读提示，手动点击「继续对话」投递。",
							linkReplyAutoContinue,
							onLinkReplyAutoContinueChange,
						)}
						{toggleRow(
							"link-interrupt",
							"允许对话来信打断正在运行的回合",
							"开启时，其他对话的提问会插到当前回合的下一步（你正在干活也能立刻看到并作答），回信也会直接注入你的回合，不必等整轮跑完；关闭后所有来信一律排队，等当前回合结束再处理（更安静，但对方要等）。",
							linkInterrupt,
							onLinkInterruptChange,
						)}
						{toggleRow(
							"link-progress",
							"把对方正在做的步骤回传给我",
							"开启后，当别的对话因为我发出的提问而在干活时，每 8 秒（每封信最多 5 条）回传一行「↳ 正在做：<工具>」的进展播报，不必干等；属于单向通知，不需要回复。默认关闭，避免刷屏。",
							linkProgress,
							onLinkProgressChange,
						)}
					</div>
				</section>
			)}
		</div>
	);
}

function depthSectionVisible(maxDepth: number, query: string, matches: (...texts: string[]) => boolean): boolean {
	return (
		maxDepth >= 0 &&
		(matches("子代理", "嵌套", "深度", "subagent", "depth", "spawn", "步数", "maxSteps") || query.trim().length === 0)
	);
}
