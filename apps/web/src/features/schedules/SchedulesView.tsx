import { useCallback, useEffect, useState } from "react";
import type { MagpieModel, Schedule, ScheduleInput, ScheduleRun, ThinkingLevel, Workspace } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { ModelSelect, ProjectSelect, thinkingLabel } from "../../components/selectors";
import { formatDateTime, formatRelativeTime } from "../../format";

export interface SchedulesViewProps {
	workspaces: Workspace[];
	models: MagpieModel[];
	activeWorkspaceId: string;
	version: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onOpenConversation: (id: string) => void;
	onClose: () => void;
}

interface FormState {
	id: string | null;
	name: string;
	cron: string;
	timezone: string;
	prompt: string;
	workspaceId: string;
	model: string;
	thinking: ThinkingLevel | null;
	reuseConversation: boolean;
	missedRunGraceMinutes: number;
	enabled: boolean;
}

const CRON_PRESETS: { label: string; cron: string }[] = [
	{ label: "每 5 分钟", cron: "*/5 * * * *" },
	{ label: "每小时", cron: "0 * * * *" },
	{ label: "每天 9 点", cron: "0 9 * * *" },
	{ label: "工作日 9 点", cron: "0 9 * * 1-5" },
	{ label: "每周一 9 点", cron: "0 9 * * 1" },
	{ label: "每月 1 日 9 点", cron: "0 9 1 * *" },
];

const STATUS_META: Record<string, { label: string; cls: string }> = {
	running: { label: "运行中", cls: "blue" },
	ok: { label: "成功", cls: "green" },
	error: { label: "失败", cls: "red" },
	skipped: { label: "已跳过", cls: "amber" },
};

function emptyForm(workspaceId: string): FormState {
	return {
		id: null,
		name: "",
		cron: "0 9 * * *",
		timezone: "",
		prompt: "",
		workspaceId,
		model: "",
		thinking: null,
		reuseConversation: false,
		missedRunGraceMinutes: 0,
		enabled: true,
	};
}

function formFromSchedule(s: Schedule): FormState {
	return {
		id: s.id,
		name: s.name,
		cron: s.cron,
		timezone: s.timezone ?? "",
		prompt: s.prompt,
		workspaceId: s.workspaceId,
		model: s.model ?? "",
		thinking: s.thinkingLevel ?? null,
		reuseConversation: s.reuseConversation ?? false,
		missedRunGraceMinutes: s.missedRunGraceMinutes ?? 0,
		enabled: s.enabled,
	};
}

export function SchedulesView({ workspaces, models, activeWorkspaceId, version, notify, onOpenConversation, onClose }: SchedulesViewProps) {
	const [schedules, setSchedules] = useState<Schedule[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [form, setForm] = useState<FormState | null>(null);
	const [formError, setFormError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [runs, setRuns] = useState<ScheduleRun[]>([]);
	const [runsLoading, setRunsLoading] = useState(false);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [tick, setTick] = useState(0);

	const loadSchedules = useCallback(async () => {
		try {
			const list = await api.get<Schedule[]>("/api/schedules");
			setSchedules(list);
			setLoadError(null);
			setSelectedId((cur) => (cur && list.some((s) => s.id === cur) ? cur : (list[0]?.id ?? null)));
		} catch (err) {
			setLoadError(errorText(err));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadSchedules();
	}, [loadSchedules, version, tick]);

	const loadRuns = useCallback(async (scheduleId: string | null) => {
		if (!scheduleId) {
			setRuns([]);
			return;
		}
		setRunsLoading(true);
		try {
			const list = await api.get<ScheduleRun[]>(`/api/schedules/${scheduleId}/runs?limit=20`);
			setRuns(list);
		} catch {
			setRuns([]);
		} finally {
			setRunsLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!form) void loadRuns(selectedId);
	}, [selectedId, loadRuns, version, form, tick]);

	const selected = schedules.find((s) => s.id === selectedId) ?? null;

	const startCreate = () => {
		const wsId = activeWorkspaceId || workspaces[0]?.id || "";
		setForm(emptyForm(wsId));
		setFormError(null);
	};

	const startEdit = (s: Schedule) => {
		setSelectedId(s.id);
		setForm(formFromSchedule(s));
		setFormError(null);
	};

	const save = async () => {
		if (!form) return;
		if (!form.name.trim()) return setFormError("请填写任务名称");
		if (!form.cron.trim()) return setFormError("请填写 Cron 表达式");
		if (!form.prompt.trim()) return setFormError("请填写要执行的提示词");
		if (!form.workspaceId) return setFormError("请选择工作区（可先打开一个项目）");
		setSaving(true);
		setFormError(null);
		try {
			const body: ScheduleInput = {
				name: form.name.trim(),
				cron: form.cron.trim(),
				timezone: form.timezone.trim() || null,
				prompt: form.prompt.trim(),
				workspaceId: form.workspaceId,
				model: form.model || null,
				thinkingLevel: form.thinking,
				reuseConversation: form.reuseConversation,
				missedRunGraceMinutes: Math.max(0, Math.min(1440, Math.floor(Number(form.missedRunGraceMinutes) || 0))),
				enabled: form.enabled,
			};
			const saved = form.id
				? await api.patch<Schedule>(`/api/schedules/${form.id}`, body)
				: await api.post<Schedule>("/api/schedules", body);
			notify(form.id ? "定时任务已更新" : "定时任务已创建", "ok");
			setSelectedId(saved.id);
			setForm(null);
			await loadSchedules();
		} catch (err) {
			setFormError(errorText(err));
		} finally {
			setSaving(false);
		}
	};

	const toggleEnabled = async (s: Schedule) => {
		setBusyId(`toggle-${s.id}`);
		try {
			await api.patch(`/api/schedules/${s.id}`, { enabled: !s.enabled });
			await loadSchedules();
		} catch (err) {
			notify(`更新失败：${errorText(err)}`, "error");
		} finally {
			setBusyId(null);
		}
	};

	const runNow = async (s: Schedule) => {
		setBusyId(`run-${s.id}`);
		try {
			const run = await api.post<ScheduleRun>(`/api/schedules/${s.id}/run`);
			notify(run.status === "skipped" ? "上一次运行尚未结束，本次已跳过" : `已触发「${s.name}」`, run.status === "skipped" ? "info" : "ok");
			setTick((t) => t + 1);
		} catch (err) {
			notify(`执行失败：${errorText(err)}`, "error");
		} finally {
			setBusyId(null);
		}
	};

	const remove = async (s: Schedule) => {
		if (!window.confirm(`删除定时任务「${s.name}」及其运行记录？`)) return;
		setBusyId(`del-${s.id}`);
		try {
			await api.del(`/api/schedules/${s.id}`);
			notify(`已删除定时任务「${s.name}」`, "info");
			if (selectedId === s.id) setSelectedId(null);
			if (form?.id === s.id) setForm(null);
			await loadSchedules();
		} catch (err) {
			notify(`删除失败：${errorText(err)}`, "error");
		} finally {
			setBusyId(null);
		}
	};

	const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? "（已移除的工作区）";
	const modelName = (id: string | null) => {
		if (!id) return "默认模型";
		return models.find((m) => m.id === id)?.name ?? id;
	};

	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="clock" size={14} /> 定时任务
				</span>
			}
			meta="按 Cron 计划自动发起对话 · 每次新建对话或复用同一个对话"
			onClose={onClose}
			size="lg"
			flushBody
			headExtra={
				<button type="button" className="btn sm primary" style={{ marginLeft: "auto" }} onClick={startCreate}>
					<Icon name="plus" size={12} /> 新建任务
				</button>
			}
		>
			<div className="sched-layout">
				<div className="sched-list">
					{loading && schedules.length === 0 && <div className="sidebar-empty">正在加载定时任务…</div>}
					{loadError && <div className="error-banner">{loadError}</div>}
					{!loading && !loadError && schedules.length === 0 && (
						<div className="panel-card">
							<div className="files-placeholder" style={{ padding: "28px 16px" }}>
								<Icon name="clock" size={26} />
								<span>还没有定时任务</span>
								<button type="button" className="btn primary sm" onClick={startCreate}>
									<Icon name="plus" size={12} /> 创建第一个定时任务
								</button>
							</div>
						</div>
					)}
					{schedules.map((s) => {
						const meta = s.lastStatus ? STATUS_META[s.lastStatus] : null;
						return (
							<div
								key={s.id}
								className={`sched-card ${selectedId === s.id ? "selected" : ""}`}
								onClick={() => {
									setSelectedId(s.id);
									setForm(null);
								}}
							>
								<div className="row">
									<button
										type="button"
										className={`switch ${s.enabled ? "on" : ""}`}
										title={s.enabled ? "点击停用" : "点击启用"}
										disabled={busyId === `toggle-${s.id}`}
										onClick={(e) => {
											e.stopPropagation();
											void toggleEnabled(s);
										}}
									/>
									<span className="sched-name">{s.name}</span>
									{meta && <span className={`badge ${meta.cls}`}>{meta.label}</span>}
								</div>
								<div className="sched-prompt">{s.prompt}</div>
								<div className="sched-meta">
									<span className="badge mono">{s.cron}</span>
									{s.timezone && <span className="badge">{s.timezone}</span>}
									<span className="badge">{workspaceName(s.workspaceId)}</span>
									{s.reuseConversation && <span className="badge blue">同一对话</span>}
									<span className="badge">
										{modelName(s.model)}
										{s.thinkingLevel ? ` · 思考 ${thinkingLabel(s.thinkingLevel)}` : ""}
									</span>
								</div>
								<div className="sched-meta">
									{s.nextRunAt && s.enabled ? <span>下次运行：{formatDateTime(s.nextRunAt)}</span> : <span>{s.enabled ? "未计划下次运行" : "已停用"}</span>}
									{s.lastRunAt && <span>上次：{formatRelativeTime(s.lastRunAt)}</span>}
								</div>
								<div className="sched-actions">
									<button
										type="button"
										className="btn sm"
										disabled={busyId === `run-${s.id}`}
										onClick={(e) => {
											e.stopPropagation();
											void runNow(s);
										}}
									>
										<Icon name="play" size={12} /> {busyId === `run-${s.id}` ? "触发中…" : "立即执行"}
									</button>
									<button
										type="button"
										className="btn sm"
										onClick={(e) => {
											e.stopPropagation();
											startEdit(s);
										}}
									>
										<Icon name="edit" size={12} /> 编辑
									</button>
									<button
										type="button"
										className="btn sm danger"
										disabled={busyId === `del-${s.id}`}
										onClick={(e) => {
											e.stopPropagation();
											void remove(s);
										}}
									>
										<Icon name="trash" size={12} /> 删除
									</button>
								</div>
							</div>
						);
					})}
				</div>

				<div className="sched-side">
					{form && (
						<div className="panel-card">
							<div className="panel-card-head">
								<Icon name={form.id ? "edit" : "plus"} size={14} /> {form.id ? "编辑定时任务" : "新建定时任务"}
								<span className="spacer" />
								<button type="button" className="btn sm ghost" onClick={() => setForm(null)}>
									取消
								</button>
							</div>
							<div className="panel-card-body">
								<div className="form-grid">
									<div className="field">
										<label>任务名称</label>
										<input className="input" placeholder="例如：每日代码巡检" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
									</div>
									<div className="field">
										<label>启用</label>
										<label className="checkbox" style={{ height: 30 }}>
											<input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
											保存后立即按 Cron 计划运行
										</label>
									</div>
									<div className="field">
										<label>Cron 表达式（分 时 日 月 周）</label>
										<input className="input mono" placeholder="0 9 * * *" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
										<div className="cron-presets">
											{CRON_PRESETS.map((p) => (
												<button key={p.cron} type="button" className="btn sm" title={p.cron} onClick={() => setForm({ ...form, cron: p.cron })}>
													{p.label}
												</button>
											))}
										</div>
									</div>
									<div className="field">
										<label>时区（可选，IANA 名称，例如 Asia/Shanghai；留空使用本机时区）</label>
										<input className="input mono" placeholder="Asia/Shanghai" value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
									</div>
									<div className="field">
										<label>工作区</label>
										<ProjectSelect
											workspaces={workspaces}
											value={form.workspaceId}
											onChange={(id) => setForm({ ...form, workspaceId: id })}
											direction="down"
											triggerVariant="field"
											tip="工作区"
											placeholder="选择工作区…"
										/>
									</div>
									<div className="field">
										<label>模型与思考强度</label>
										<ModelSelect
											models={models}
											value={form.model || null}
											onChange={(id) => setForm({ ...form, model: id ?? "" })}
											thinking={form.thinking}
											onThinkingChange={(level) => setForm({ ...form, thinking: level })}
											allowDefault
											allowThinkingDefault
											direction="down"
											triggerVariant="field"
											title="模型"
											defaultLabel="默认模型"
											placeholder="选择模型"
										/>
									</div>
									<div className="field">
										<label>错过触发补跑（分钟，0 为不补跑）</label>
										<input
											className="input"
											type="number"
											min={0}
											max={1440}
											value={form.missedRunGraceMinutes}
											onChange={(e) => setForm({ ...form, missedRunGraceMinutes: Number(e.target.value) })}
										/>
									</div>
									<div className="field span-2">
										<label>对话方式</label>
										<label className="checkbox" style={{ height: 30 }}>
											<input
												type="checkbox"
												checked={form.reuseConversation}
												onChange={(e) => setForm({ ...form, reuseConversation: e.target.checked })}
											/>
											使用同一个对话运行（每次触发都追加到同一对话；关闭则每次新建对话）
										</label>
									</div>
									<div className="field span-2">
										<label>提示词（每次触发时作为用户消息发送）</label>
										<textarea
											className="input"
											style={{ minHeight: 110 }}
											placeholder="例如：检查仓库中未提交的改动，总结风险并给出修复建议。"
											value={form.prompt}
											onChange={(e) => setForm({ ...form, prompt: e.target.value })}
										/>
									</div>
								</div>
								{formError && (
									<div className="error-banner">
										<Icon name="x" size={13} />
										<span className="grow">{formError}</span>
									</div>
								)}
								<div className="row">
									<span className="spacer" />
									<button type="button" className="btn" onClick={() => setForm(null)}>
										取消
									</button>
									<button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
										<Icon name="save" size={13} /> {saving ? "保存中…" : form.id ? "保存修改" : "创建任务"}
									</button>
								</div>
							</div>
						</div>
					)}

					{!form && (
						<div className="panel-card">
							<div className="panel-card-head">
								<Icon name="clock" size={14} /> 运行记录
								<span className="hint">{selected ? `「${selected.name}」最近 20 次` : "选择一个定时任务查看"}</span>
								<span className="spacer" />
								<button type="button" className="btn sm ghost" title="刷新" onClick={() => setTick((t) => t + 1)}>
									<Icon name="refresh" size={12} />
								</button>
							</div>
							<div className="panel-card-body flush">
								{!selected && <div className="sidebar-empty">在左侧选择一个定时任务，或点击「新建任务」。</div>}
								{runsLoading && runs.length === 0 && <div className="sidebar-empty">加载中…</div>}
								{selected && !runsLoading && runs.length === 0 && <div className="sidebar-empty">还没有运行记录，点击「立即执行」试试。</div>}
								{runs.map((run) => {
									const meta = STATUS_META[run.status] ?? { label: run.status, cls: "" };
									const duration = run.finishedAt ? `${((run.finishedAt - run.startedAt) / 1000).toFixed(1)}s` : "进行中";
									return (
										<div className="run-row" key={run.id}>
											<span className={`badge ${meta.cls}`}>{meta.label}</span>
											<div className="run-main">
												<div className="row wrap" style={{ gap: 6 }}>
													<span className="mono" style={{ fontSize: 11.5 }}>{formatDateTime(run.startedAt)}</span>
													<span className="faint" style={{ fontSize: 11 }}>耗时 {duration}</span>
													{run.conversationId && (
														<button type="button" className="btn sm" onClick={() => onOpenConversation(run.conversationId!)}>
															<Icon name="chat" size={11} /> 查看对话
														</button>
													)}
												</div>
												{run.error && <span className="run-err">{run.error}</span>}
											</div>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{!form && selected && (
						<div className="panel-card">
							<div className="panel-card-head">
								<Icon name="file-text" size={14} /> 任务详情
								<span className="hint">{selected.name}</span>
							</div>
							<div className="panel-card-body">
								<div className="kv">
									<span className="k">Cron</span>
									<span className="v mono">
										{selected.cron}
										{selected.timezone ? ` · ${selected.timezone}` : " · 本机时区"}
									</span>
								</div>
								<div className="kv">
									<span className="k">工作区</span>
									<span className="v">{workspaceName(selected.workspaceId)}</span>
								</div>
								<div className="kv">
									<span className="k">模型</span>
									<span className="v">
										{modelName(selected.model)}
										{selected.thinkingLevel ? ` · 思考 ${thinkingLabel(selected.thinkingLevel)}` : ""}
									</span>
								</div>
								<div className="kv">
									<span className="k">对话方式</span>
									<span className="v">
										{selected.reuseConversation ? "复用同一个对话" : "每次新建对话"}
										{selected.reuseConversation && selected.conversationId && (
											<button
												type="button"
												className="btn sm"
												style={{ marginLeft: 8 }}
												onClick={() => onOpenConversation(selected.conversationId!)}
											>
												<Icon name="chat" size={11} /> 查看对话
											</button>
										)}
									</span>
								</div>
								<div className="kv">
									<span className="k">提示词</span>
									<span className="v pre">{selected.prompt}</span>
								</div>
							</div>
						</div>
					)}
				</div>
			</div>
		</Modal>
	);
}
