import type { MessageKey } from "./../../i18n";
import { useCallback, useEffect, useState } from "react";
import type { MagpieModel, Schedule, ScheduleInput, ScheduleRun, ThinkingLevel, Workspace } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { ModelSelect, ProjectSelect, thinkingLabel } from "../../components/selectors";
import { formatDateTime, formatRelativeTime } from "../../format";
import { useI18n } from "../../i18n";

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

const CRON_PRESETS: { labelKey: string; cron: string }[] = [
	{ labelKey: "schedules.cron.every5Min", cron: "*/5 * * * *" },
	{ labelKey: "schedules.cron.hourly", cron: "0 * * * *" },
	{ labelKey: "schedules.cron.daily9", cron: "0 9 * * *" },
	{ labelKey: "schedules.cron.weekdays9", cron: "0 9 * * 1-5" },
	{ labelKey: "schedules.cron.weeklyMon9", cron: "0 9 * * 1" },
	{ labelKey: "schedules.cron.monthly1st9", cron: "0 9 1 * *" },
];

const STATUS_META: Record<string, { labelKey: string; cls: string }> = {
	running: { labelKey: "schedules.status.running", cls: "blue" },
	ok: { labelKey: "schedules.status.ok", cls: "green" },
	error: { labelKey: "schedules.status.error", cls: "red" },
	skipped: { labelKey: "schedules.status.skipped", cls: "amber" },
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
	const { t } = useI18n();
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
		if (!form.name.trim()) return setFormError(t("schedules.error.nameRequired"));
		if (!form.cron.trim()) return setFormError(t("schedules.error.cronRequired"));
		if (!form.prompt.trim()) return setFormError(t("schedules.error.promptRequired"));
		if (!form.workspaceId) return setFormError(t("schedules.error.workspaceRequired"));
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
			notify(form.id ? t("schedules.notify.updated") : t("schedules.notify.created"), "ok");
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
			notify(t("schedules.notify.updateFailed", { detail: errorText(err) }), "error");
		} finally {
			setBusyId(null);
		}
	};

	const runNow = async (s: Schedule) => {
		setBusyId(`run-${s.id}`);
		try {
			const run = await api.post<ScheduleRun>(`/api/schedules/${s.id}/run`);
			notify(run.status === "skipped" ? t("schedules.notify.skippedLastRunning") : t("schedules.notify.triggered", { name: s.name }), run.status === "skipped" ? "info" : "ok");
			setTick((t) => t + 1);
		} catch (err) {
			notify(t("schedules.notify.runFailed", { detail: errorText(err) }), "error");
		} finally {
			setBusyId(null);
		}
	};

	const remove = async (s: Schedule) => {
		if (!window.confirm(t("schedules.confirm.delete", { name: s.name }))) return;
		setBusyId(`del-${s.id}`);
		try {
			await api.del(`/api/schedules/${s.id}`);
			notify(t("schedules.notify.deleted", { name: s.name }), "info");
			if (selectedId === s.id) setSelectedId(null);
			if (form?.id === s.id) setForm(null);
			await loadSchedules();
		} catch (err) {
			notify(t("schedules.notify.deleteFailed", { detail: errorText(err) }), "error");
		} finally {
			setBusyId(null);
		}
	};

	const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? t("schedules.workspace.removed");
	const modelName = (id: string | null) => {
		if (!id) return t("schedules.model.default");
		return models.find((m) => m.id === id)?.name ?? id;
	};

	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="clock" size={14} /> {t("schedules.title")}
				</span>
			}
			meta={t("schedules.subtitle")}
			onClose={onClose}
			size="lg"
			flushBody
			headExtra={
				<button type="button" className="btn sm primary" style={{ marginLeft: "auto" }} onClick={startCreate}>
					<Icon name="plus" size={12} /> {t("schedules.action.newTask")}
				</button>
			}
		>
			<div className="sched-layout">
				<div className="sched-list">
					{loading && schedules.length === 0 && <div className="sidebar-empty">{t("schedules.loading")}</div>}
					{loadError && <div className="error-banner">{loadError}</div>}
					{!loading && !loadError && schedules.length === 0 && (
						<div className="panel-card">
							<div className="files-placeholder" style={{ padding: "28px 16px" }}>
								<Icon name="clock" size={26} />
								<span>{t("schedules.empty")}</span>
								<button type="button" className="btn primary sm" onClick={startCreate}>
									<Icon name="plus" size={12} /> {t("schedules.action.createFirst")}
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
										title={s.enabled ? t("schedules.switch.disableTip") : t("schedules.switch.enableTip")}
										disabled={busyId === `toggle-${s.id}`}
										onClick={(e) => {
											e.stopPropagation();
											void toggleEnabled(s);
										}}
									/>
									<span className="sched-name">{s.name}</span>
									{meta && <span className={`badge ${meta.cls}`}>{t((meta.labelKey) as MessageKey)}</span>}
								</div>
								<div className="sched-prompt">{s.prompt}</div>
								<div className="sched-meta">
									<span className="badge mono">{s.cron}</span>
									{s.timezone && <span className="badge">{s.timezone}</span>}
									<span className="badge">{workspaceName(s.workspaceId)}</span>
									{s.reuseConversation && <span className="badge blue">{t("schedules.badge.sameConversation")}</span>}
									<span className="badge">
										{modelName(s.model)}
										{s.thinkingLevel ? ` · ${t("schedules.thinkingLabel", { level: thinkingLabel(s.thinkingLevel) })}` : ""}
									</span>
								</div>
								<div className="sched-meta">
									{s.nextRunAt && s.enabled ? <span>{t("schedules.nextRun", { time: formatDateTime(s.nextRunAt) })}</span> : <span>{s.enabled ? t("schedules.notScheduled") : t("schedules.disabled")}</span>}
									{s.lastRunAt && <span>{t("schedules.lastRun", { time: formatRelativeTime(s.lastRunAt) })}</span>}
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
										<Icon name="play" size={12} /> {busyId === `run-${s.id}` ? t("schedules.action.triggering") : t("schedules.action.runNow")}
									</button>
									<button
										type="button"
										className="btn sm"
										onClick={(e) => {
											e.stopPropagation();
											startEdit(s);
										}}
									>
										<Icon name="edit" size={12} /> {t("schedules.action.edit")}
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
										<Icon name="trash" size={12} /> {t("common.delete")}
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
								<Icon name={form.id ? "edit" : "plus"} size={14} /> {form.id ? t("schedules.form.editTitle") : t("schedules.form.createTitle")}
								<span className="spacer" />
								<button type="button" className="btn sm ghost" onClick={() => setForm(null)}>
									{t("common.cancel")}
								</button>
							</div>
							<div className="panel-card-body">
								<div className="form-grid">
									<div className="field">
										<label>{t("schedules.form.nameLabel")}</label>
										<input className="input" placeholder={t("schedules.form.namePlaceholder")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
									</div>
									<div className="field">
										<label>{t("schedules.form.enabledLabel")}</label>
										<label className="checkbox" style={{ height: 30 }}>
											<input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
											{t("schedules.form.enabledHint")}
										</label>
									</div>
									<div className="field">
										<label>{t("schedules.form.cronLabel")}</label>
										<input className="input mono" placeholder="0 9 * * *" value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
										<div className="cron-presets">
											{CRON_PRESETS.map((p) => (
												<button key={p.cron} type="button" className="btn sm" title={p.cron} onClick={() => setForm({ ...form, cron: p.cron })}>
													{t((p.labelKey) as MessageKey)}
												</button>
											))}
										</div>
									</div>
									<div className="field">
										<label>{t("schedules.form.timezoneLabel")}</label>
										<input className="input mono" placeholder="Asia/Shanghai" value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
									</div>
									<div className="field">
										<label>{t("schedules.form.workspaceLabel")}</label>
										<ProjectSelect
											workspaces={workspaces}
											value={form.workspaceId}
											onChange={(id) => setForm({ ...form, workspaceId: id })}
											direction="down"
											triggerVariant="field"
											tip={t("schedules.form.workspaceLabel")}
											placeholder={t("schedules.form.workspacePlaceholder")}
										/>
									</div>
									<div className="field">
										<label>{t("schedules.form.modelThinkingLabel")}</label>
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
											title={t("schedules.form.modelLabel")}
											defaultLabel={t("schedules.model.default")}
											placeholder={t("schedules.form.modelPlaceholder")}
										/>
									</div>
									<div className="field">
										<label>{t("schedules.form.graceLabel")}</label>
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
										<label>{t("schedules.form.conversationModeLabel")}</label>
										<label className="checkbox" style={{ height: 30 }}>
											<input
												type="checkbox"
												checked={form.reuseConversation}
												onChange={(e) => setForm({ ...form, reuseConversation: e.target.checked })}
											/>
											{t("schedules.form.reuseHint")}
										</label>
									</div>
									<div className="field span-2">
										<label>{t("schedules.form.promptLabel")}</label>
										<textarea
											className="input"
											style={{ minHeight: 110 }}
											placeholder={t("schedules.form.promptPlaceholder")}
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
										{t("common.cancel")}
									</button>
									<button type="button" className="btn primary" disabled={saving} onClick={() => void save()}>
										<Icon name="save" size={13} /> {saving ? t("common.saving") : form.id ? t("schedules.form.saveChanges") : t("schedules.form.createTask")}
									</button>
								</div>
							</div>
						</div>
					)}

					{!form && (
						<div className="panel-card">
							<div className="panel-card-head">
								<Icon name="clock" size={14} /> {t("schedules.runs.title")}
								<span className="hint">{selected ? t("schedules.runs.recentHint", { name: selected.name }) : t("schedules.runs.selectHint")}</span>
								<span className="spacer" />
								<button type="button" className="btn sm ghost" title={t("schedules.runs.refreshTitle")} onClick={() => setTick((t) => t + 1)}>
									<Icon name="refresh" size={12} />
								</button>
							</div>
							<div className="panel-card-body flush">
								{!selected && <div className="sidebar-empty">{t("schedules.runs.emptySelect")}</div>}
								{runsLoading && runs.length === 0 && <div className="sidebar-empty">{t("common.loading")}</div>}
								{selected && !runsLoading && runs.length === 0 && <div className="sidebar-empty">{t("schedules.runs.emptyRuns")}</div>}
								{runs.map((run) => {
									const meta = STATUS_META[run.status] ? { label: t((STATUS_META[run.status]!.labelKey) as MessageKey), cls: STATUS_META[run.status]!.cls } : { label: run.status, cls: "" };
									const duration = run.finishedAt ? `${((run.finishedAt - run.startedAt) / 1000).toFixed(1)}s` : t("schedules.runs.inProgress");
									return (
										<div className="run-row" key={run.id}>
											<span className={`badge ${meta.cls}`}>{meta.label}</span>
											<div className="run-main">
												<div className="row wrap" style={{ gap: 6 }}>
													<span className="mono" style={{ fontSize: 11.5 }}>{formatDateTime(run.startedAt)}</span>
													<span className="faint" style={{ fontSize: 11 }}>{t("schedules.runs.duration", { duration })}</span>
													{run.conversationId && (
														<button type="button" className="btn sm" onClick={() => onOpenConversation(run.conversationId!)}>
															<Icon name="chat" size={11} /> {t("schedules.runs.viewConversation")}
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
								<Icon name="file-text" size={14} /> {t("schedules.detail.title")}
								<span className="hint">{selected.name}</span>
							</div>
							<div className="panel-card-body">
								<div className="kv">
									<span className="k">Cron</span>
									<span className="v mono">
										{selected.cron}
										{selected.timezone ? ` · ${selected.timezone}` : ` · ${t("schedules.detail.localTimezone")}`}
									</span>
								</div>
								<div className="kv">
									<span className="k">{t("schedules.form.workspaceLabel")}</span>
									<span className="v">{workspaceName(selected.workspaceId)}</span>
								</div>
								<div className="kv">
									<span className="k">{t("schedules.form.modelLabel")}</span>
									<span className="v">
										{modelName(selected.model)}
										{selected.thinkingLevel ? ` · ${t("schedules.thinkingLabel", { level: thinkingLabel(selected.thinkingLevel) })}` : ""}
									</span>
								</div>
								<div className="kv">
									<span className="k">{t("schedules.form.conversationModeLabel")}</span>
									<span className="v">
										{selected.reuseConversation ? t("schedules.detail.reuseConversation") : t("schedules.detail.newConversationEachRun")}
										{selected.reuseConversation && selected.conversationId && (
											<button
												type="button"
												className="btn sm"
												style={{ marginLeft: 8 }}
												onClick={() => onOpenConversation(selected.conversationId!)}
											>
												<Icon name="chat" size={11} /> {t("schedules.runs.viewConversation")}
											</button>
										)}
									</span>
								</div>
								<div className="kv">
									<span className="k">{t("schedules.detail.promptLabel")}</span>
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
