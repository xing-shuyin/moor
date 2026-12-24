import { useEffect, useState } from "react";
import type { SubagentRun } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { formatDuration, shortModelName } from "../../format";

/** Ticking elapsed time while a subagent is running, or its final duration once finished. */
function SubagentElapsed({ run }: { run: SubagentRun }) {
	const [, setTick] = useState(0);
	const running = run.status === "running";
	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => setTick((t) => t + 1), 250);
		return () => window.clearInterval(timer);
	}, [running]);
	const ms = run.durationMs ?? (running ? Math.max(0, Date.now() - run.startedAt) : undefined);
	if (ms === undefined) return null;
	return (
		<span className="tool-duration" data-tip="子代理耗时">
			<Icon name="clock" size={11} /> {formatDuration(ms)}
		</span>
	);
}

export function subagentStatusLabel(status: SubagentRun["status"]): string {
	return status === "running" ? "运行中" : status === "done" ? "已完成" : status === "cancelled" ? "已取消" : "失败";
}

export function subagentStatusIcon(status: SubagentRun["status"]): string {
	return status === "running" ? "spinner" : status === "done" ? "check" : status === "cancelled" ? "minus" : "x";
}

export interface SubagentCardProps {
	run: SubagentRun;
	onOpen?: (run: SubagentRun) => void;
	onCancel?: (run: SubagentRun) => void;
}

/** Rich inline card for a `spawn_subagent` call: title, live status/activity, model, steps, tokens, summary. */
export function SubagentCard({ run, onOpen, onCancel }: SubagentCardProps) {
	const label = subagentStatusLabel(run.status);
	const usage = run.usage;
	const taskPreview = run.task.length > 360 ? `${run.task.slice(0, 360)}…` : run.task;
	return (
		<div className={`subagent-card ${run.status}`} data-subagent-id={run.id}>
			<div className="subagent-head">
				<span className="subagent-icon">
					<Icon name="layers" size={13} />
				</span>
				<span className="subagent-title" title={run.title}>
					{run.title}
				</span>
				<span className={`subagent-status ${run.status}`}>
					<Icon name={subagentStatusIcon(run.status)} size={11} className={run.status === "running" ? "spin" : undefined} />
					{label}
				</span>
				{run.readOnly && <span className="badge">只读</span>}
				{run.depth > 1 && <span className="badge accent">深度 {run.depth}</span>}
				{run.background && <span className="badge">后台</span>}
				<span className="spacer" />
				<SubagentElapsed run={run} />
				{onOpen && (
					<button type="button" className="btn sm ghost" onClick={() => onOpen(run)}>
						<Icon name="eye" size={11} /> 过程
					</button>
				)}
				{run.status === "running" && onCancel && (
					<button type="button" className="icon-btn sm" data-tip="取消" aria-label="取消子代理" onClick={() => onCancel(run)}>
						<Icon name="stop" size={11} />
					</button>
				)}
			</div>
			<div className="subagent-meta">
				<span className="badge mono" title={run.model}>
					{shortModelName(run.model)}
				</span>
				<span>{run.steps ?? 0} 步</span>
				{usage && (
					<span>
						tokens {usage.inputTokens}/{usage.outputTokens}
					</span>
				)}
				<span className="mono" title={run.id}>
					{run.id.slice(0, 12)}
				</span>
				{run.status === "running" && run.lastActivity && (
					<span className="subagent-activity">
						<Icon name="spinner" size={10} className="spin" /> {run.lastActivity}
					</span>
				)}
			</div>
			<div className="subagent-task">
				<span className="subagent-k">任务</span>
				<span className="subagent-task-text">{taskPreview}</span>
			</div>
			{run.error && (
				<div className="subagent-error">
					<Icon name="x" size={11} /> {run.error}
				</div>
			)}
			{run.summary && (
				<div className="subagent-summary">
					<div className="subagent-k">{run.status === "done" ? "结果" : "输出"}</div>
					<pre>{run.summary}</pre>
				</div>
			)}
		</div>
	);
}
