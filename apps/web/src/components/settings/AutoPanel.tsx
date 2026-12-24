import { useEffect, useState } from "react";
import type { AutoSettings, MagpieModel, NumericAutoSettingKey } from "@app/protocol";
import { AUTO_SETTINGS_RANGES, DEFAULT_AUTO_SETTINGS, normalizeAutoSettings } from "@app/protocol";
import { Icon } from "../Icon";
import { ModelSelect, type ModelSelectAcpAgent } from "../selectors";

export interface AutoPanelProps {
	settings: AutoSettings;
	models: readonly MagpieModel[];
	onChange: (next: AutoSettings) => void;
	query: string;
}

interface FieldDef {
	key: NumericAutoSettingKey;
	title: string;
	desc: string;
	unit?: string;
}

const BUDGET_FIELDS: FieldDef[] = [
	{
		key: "maxIterationsPerMilestone",
		title: "每阶段迭代次数上限",
		desc: "同一个阶段里执行/审计会话最多跑多少轮（超过后暂停并可「突破上限并继续」）。",
		unit: "轮",
	},
	{
		key: "maxTotalIterations",
		title: "总迭代次数上限",
		desc: "一次自动任务从开始到结束最多跑多少轮执行/审计迭代。",
		unit: "轮",
	},
	{
		key: "maxTokens",
		title: "token 预算上限",
		desc: "一次自动任务累计输入 + 输出 tokens 的上限；超出后暂停，可选择「突破上限并继续」自动翻倍。",
		unit: "tokens",
	},
	{
		key: "maxWallClockMin",
		title: "总运行时长上限",
		desc: "一次自动任务累计实际工作时长（不含等待你回答的时间）上限。",
		unit: "分钟",
	},
	{
		key: "maxAuditsPerMilestone",
		title: "每阶段审计未通过上限",
		desc: "同一阶段审计连续给出 not_met 的次数达到该值后暂停，交给人决定是否继续迭代（可设为 0：第一次未通过即停）。",
		unit: "次",
	},
];

const TIMEOUT_FIELDS: FieldDef[] = [
	{
		key: "iterationTimeoutMin",
		title: "单轮执行超时",
		desc: "一次执行迭代（一个执行会话）的墙钟上限。临近上限前约 90 秒宿主会提醒它收尾并写交接单；真超时会保存为 wip 提交、下一轮继续。章程里写了 budget.iterationTimeoutMin 时以章程为准。",
		unit: "分钟",
	},
	{
		key: "draftTimeoutMin",
		title: "章程起草超时",
		desc: "规划会话（起草章程 / AI 生成目标使用同一类只读会话）的墙钟上限；AI 生成目标复用该超时。",
		unit: "分钟",
	},
	{
		key: "auditTimeoutMin",
		title: "阶段审计超时",
		desc: "阶段边界独立只读审计会话（含终局审计）的墙钟上限。",
		unit: "分钟",
	},
	{
		key: "checkTimeoutSec",
		title: "单条验收检查超时",
		desc: "宿主运行一条验收检查命令的默认硬超时上限（秒），检查定义里也可单独写 timeoutMs 覆盖。",
		unit: "秒",
	},
];

/** Settings → 自动任务: default budget, timeouts and role models for auto-mode runs. */
export function AutoPanel({ settings, models, onChange, query }: AutoPanelProps) {
	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));
	const [acpAgents, setAcpAgents] = useState<readonly ModelSelectAcpAgent[]>([]);
	useEffect(() => {
		let cancelled = false;
		fetch("/api/acp/agents")
			.then((res) => (res.ok ? res.json() : null))
			.then((data: unknown) => {
				if (cancelled || !data || typeof data !== "object") return;
				const list = (data as { agents?: unknown }).agents;
				if (!Array.isArray(list)) return;
				const parsed: ModelSelectAcpAgent[] = [];
				for (const item of list) {
					if (!item || typeof item !== "object") continue;
					const raw = item as { id?: unknown; name?: unknown; description?: unknown };
					if (typeof raw.id !== "string" || !raw.id.trim()) continue;
					parsed.push({
						id: raw.id.trim(),
						...(typeof raw.name === "string" ? { name: raw.name } : {}),
						...(typeof raw.description === "string" ? { description: raw.description } : {}),
					});
				}
				setAcpAgents(parsed);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	const setRoleModel = (role: "draft" | "executor" | "auditor", value: string | null) => {
		onChange(normalizeAutoSettings({ ...settings, models: { ...settings.models, [role]: value } }));
	};
	const roleModelFields = [
		{
			key: "draft",
			title: "规划模型（起草章程 / AI 生成目标）",
			desc: "只读规划会话使用的模型；可选 magpie 模型或 ACP Agent（ACP 规划会话只读放行，写操作与命令会被拒绝）。",
		},
		{
			key: "executor",
			title: "执行模型（阶段迭代 / 收口迭代）",
			desc: "在影子工作区执行迭代的模型；可选 magpie 模型或 ACP Agent（仅允许影子工作目录内的文件与命令，结束输出 JSON 交接单）。",
		},
		{
			key: "auditor",
			title: "审计模型（阶段审计 / 终局审计）",
			desc: "只读审计会话使用的模型；可选 magpie 模型或 ACP Agent（只读权限）。",
		},
	] as const;
	const roleModelRows = roleModelFields
		.map((field) => {
			if (!matches(field.title, field.desc, field.key, "角色模型", "模型", "ACP", "models")) return null;
			const value = settings.models[field.key];
			return (
				<div className="settings-row" key={`model-${field.key}`} data-auto-row={`model-${field.key}`}>
					<div className="row-main">
						<div className="row-title-line">
							<span className="row-title">{field.title}</span>
							<span className={`badge${value ? " green" : ""}`}>
								{value ? (value.startsWith("acp:") ? `ACP · ${value.slice(4)}` : "指定模型") : "跟随任务模型"}
							</span>
						</div>
						<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
							{field.desc}
						</div>
						<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
							默认关闭指定 · 未指定时用任务默认模型（首个可用模型）；已配置 ACP Agent：{acpAgents.length}
						</div>
					</div>
					<div className="row-side" style={{ alignItems: "center" }}>
						<ModelSelect
							models={models}
							acpAgents={acpAgents}
							value={value}
							onChange={(next) => setRoleModel(field.key, next)}
							allowDefault
							defaultLabel="跟随任务模型"
							direction="down"
							triggerVariant="field"
							title={field.title}
							placeholder="跟随任务模型"
						/>
					</div>
				</div>
			);
		})
		.filter(Boolean);
	const setField = (key: NumericAutoSettingKey, raw: number) => {
		const range = AUTO_SETTINGS_RANGES[key];
		const value = Math.round(Math.min(range.max, Math.max(range.min, raw)));
		onChange(normalizeAutoSettings({ ...settings, [key]: value }));
	};

	const renderField = (field: FieldDef) => {
		if (!matches(field.title, field.desc, field.key)) return null;
		const range = AUTO_SETTINGS_RANGES[field.key];
		const value = settings[field.key];
		return (
			<div className="settings-row" key={field.key} data-auto-row={field.key}>
				<div className="row-main">
					<div className="row-title-line">
						<span className="row-title">{field.title}</span>
						<span className="badge mono">
							{value} {field.unit}
						</span>
					</div>
					<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
						{field.desc}
					</div>
					<div className="faint mono" style={{ fontSize: 11.5, marginTop: 4 }}>
						范围 {range.min}–{range.max} · 默认 {DEFAULT_AUTO_SETTINGS[field.key]}
					</div>
				</div>
				<div className="row-side">
					<div className="collab-depth-control">
						<button
							type="button"
							className="icon-btn sm"
							aria-label={`减少${field.title}`}
							disabled={value <= range.min}
							onClick={() => setField(field.key, value - 1)}
						>
							<Icon name="minus" size={12} />
						</button>
						<input
							className="input collab-depth-input auto-setting-input"
							type="number"
							min={range.min}
							max={range.max}
							step={1}
							value={value}
							aria-label={field.title}
							onChange={(e) => {
								const next = Number(e.target.value);
								if (Number.isFinite(next)) setField(field.key, next);
							}}
						/>
						<button
							type="button"
							className="icon-btn sm"
							aria-label={`增加${field.title}`}
							disabled={value >= range.max}
							onClick={() => setField(field.key, value + 1)}
						>
							<Icon name="plus" size={12} />
						</button>
					</div>
				</div>
			</div>
		);
	};

	const budgetRows = BUDGET_FIELDS.map(renderField).filter(Boolean);
	const timeoutRows = TIMEOUT_FIELDS.map(renderField).filter(Boolean);
	const showAutoConfirm = matches("自动确认章程", "确认章程", "自动开始", "跳过确认", "autoConfirmCharter");
	const autoConfirmRow = showAutoConfirm ? (
		<div className="settings-row" key="autoConfirmCharter" data-auto-row="autoConfirmCharter">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">起草完章程后自动确认并开始运行</span>
					<span className={`badge ${settings.autoConfirmCharter ? "green" : ""}`}>{settings.autoConfirmCharter ? "已开启" : "已关闭"}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					规划会话起草的章程通过校验后，自动替你做「确认章程并开始」，跳过一次人工审阅章程的步骤（目标、约束、阶段、验收检查与预算仍完整生成并留档）。
					标记 <code>review: "ask"</code> 的阶段确认、预算暂停、弱判据与错误问题卡仍会停下来等你决定。
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					默认关闭 · 开启后新任务确认前不再等待人工
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoConfirmCharter}
					aria-label="起草完章程后自动确认并开始运行"
					className={`switch${settings.autoConfirmCharter ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoConfirmCharter: !settings.autoConfirmCharter }))}
				/>
			</div>
		</div>
	) : null;

	const showAutoApply = matches("完成后自动应用", "自动应用", "自动交付", "应用到工作区", "autoApply");
	const autoApplyRow = showAutoApply ? (
		<div className="settings-row" key="autoApply" data-auto-row="autoApply">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">完成后自动应用到工作区</span>
					<span className={`badge ${settings.autoApply ? "green" : ""}`}>{settings.autoApply ? "已开启" : "已关闭"}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					任务到达「机械验收通过 · done」且终局审计为 met 时，自动把影子工作区的改动应用到真实工作区：git 工作区创建
					<code> auto/&lt;id&gt; </code>分支提交并在真实工作区复验全部 done 检查，非 git 工作区先备份再写入；复验失败会自动回滚。
					工作区有未提交改动、改动文件在任务启动后被你改过、或终局审计非 met 时不会自动应用（报告里会说明原因，仍可手动点「应用到工作区」）。
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					默认关闭 · 开启后会改动真实工作区（可随时「撤销应用」）
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoApply}
					aria-label="完成后自动应用到工作区"
					className={`switch${settings.autoApply ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoApply: !settings.autoApply }))}
				/>
			</div>
		</div>
	) : null;

	const showAutoNext = matches("自动接续下一任务", "接续下一任务", "下一步建议", "自动接续", "autoNextTask");
	const autoNextRow = showAutoNext ? (
		<div className="settings-row" key="autoNextTask" data-auto-row="autoNextTask">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">应用成功后自动接续下一任务</span>
					<span className={`badge ${settings.autoNextTask ? "green" : ""}`}>{settings.autoNextTask ? "已开启" : "已关闭"}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					交付成功应用到真实工作区后，如果收口交接单的「下一步」非空，就自动用这些步骤创建一个新的自动任务（沿用同一工作区、参考文档与模型）。新任务仍会正常起草章程并停在「待确认章程」，不会自动开始运行；没有下一步建议时不创建。
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					默认关闭 · 只在应用成功后触发
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoNextTask}
					aria-label="应用成功后自动接续下一任务"
					className={`switch${settings.autoNextTask ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoNextTask: !settings.autoNextTask }))}
				/>
			</div>
		</div>
	) : null;
	const showAutoPush = matches("推送并创建 PR", "推送", "PR", "autoPush");
	const autoPushRow = showAutoPush ? (
		<div className="settings-row" key="autoPush" data-auto-row="autoPush">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">应用成功后自动推送并创建 PR</span>
					<span className={`badge ${settings.autoPush ? "green" : ""}`}>{settings.autoPush ? "已开启" : "已关闭"}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					仅对 git 工作区（自动分支 + 提交）生效：应用成功后把自动分支 <code>auto/&lt;id&gt;</code> 推送到 <code>origin</code>，并用本机
					<code> gh </code> CLI 以提交摘要为标题创建 PR（正文附目标与验收结果）。推送/PR 失败只记录在应用结果里，不会回滚本地应用；
					没有 origin 远端或未安装 gh 时会在报告中说明（已推送分支则保留推送结果）。
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					默认关闭 · 也可在应用成功后手动点「推送并开 PR」
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoPush}
					aria-label="应用成功后自动推送并创建 PR"
					className={`switch${settings.autoPush ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoPush: !settings.autoPush }))}
				/>
			</div>
		</div>
	) : null;

	const showCleanup = matches("清理影子工作区", "清理影子", "释放磁盘", "cleanupAfterApply");
	const cleanupRow = showCleanup ? (
		<div className="settings-row" key="cleanupAfterApply" data-auto-row="cleanupAfterApply">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">应用成功后清理影子工作区</span>
					<span className={`badge ${settings.cleanupAfterApply ? "green" : ""}`}> {settings.cleanupAfterApply ? "已开启" : "已关闭"}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					应用成功（并可推送 / 接续下一任务）后删除该任务的影子工作区目录（<code>data/auto-runs/&lt;id&gt;/work</code>），释放磁盘空间。
					应用结果、会话记录和交付报告仍保留；「撤销应用」仍可通过自动分支或备份完成，但之后不能再从影子重新应用。
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					默认关闭 · 删除后不可恢复（已应用的改动仍在真实工作区）
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.cleanupAfterApply}
					aria-label="应用成功后清理影子工作区"
					className={`switch${settings.cleanupAfterApply ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, cleanupAfterApply: !settings.cleanupAfterApply }))}
				/>
			</div>
		</div>
	) : null;
	const deliveryRows = [autoConfirmRow, autoApplyRow, autoNextRow, autoPushRow, cleanupRow].filter(Boolean);

	return (
		<div className="settings-panel collab-panel auto-settings-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">自动任务</h2>
					<span className="settings-tok">预算 · 超时 · 角色模型 · 自动交付</span>
				</div>
				<button
					type="button"
					className="btn sm"
					title="把自动任务的预算与超时恢复为内置默认值"
					onClick={() => onChange(normalizeAutoSettings(undefined))}
				>
					<Icon name="rotate-ccw" size={12} /> 恢复默认
				</button>
			</header>

			<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.6, marginBottom: 4 }}>
				这些是自动任务的默认限制，修改后对之后新建的章程生效（起草会话省略预算时会用这里的值）；已有任务的预算写在它自己的章程里，可在任务的「编辑章程」里单独改。因上限暂停的任务可以直接点「突破上限并继续」自动抬高相关上限。
			</div>

			{roleModelRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">角色模型（默认）</span>
						<span className="settings-group-meta">models · magpie / ACP</span>
					</div>
					<div className="settings-rows">{roleModelRows}</div>
				</section>
			) : null}

			{deliveryRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">自动交付</span>
						<span className="settings-group-meta">delivery</span>
					</div>
					<div className="settings-rows">{deliveryRows}</div>
				</section>
			) : null}

			{budgetRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">预算上限（每次运行）</span>
						<span className="settings-group-meta">budget</span>
					</div>
					<div className="settings-rows">{budgetRows}</div>
				</section>
			) : null}

			{timeoutRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">会话与检查超时</span>
						<span className="settings-group-meta">timeouts</span>
					</div>
					<div className="settings-rows">{timeoutRows}</div>
				</section>
			) : null}

			{query.trim() && deliveryRows.length === 0 && budgetRows.length === 0 && timeoutRows.length === 0 && roleModelRows.length === 0 ? (
				<div className="settings-empty">没有匹配「{query.trim()}」的自动任务设置</div>
			) : null}
		</div>
	);
}
