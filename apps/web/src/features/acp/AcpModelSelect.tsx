import type { MessageKey } from "./../../i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
	AcpAgentCapabilities,
	AcpCapabilitiesResponse,
	AcpMagpieModelMode,
	AcpMagpieSettings,
} from "@app/protocol";
import type { AcpChatConfigOption } from "./types";
import { Icon } from "../../components/Icon";
import { hasMessage, useI18n } from "../../i18n";

interface MagpieModelEntry {
	id: string;
	name: string;
	free?: boolean;
}

/** Minimal session model metadata for the ACP model picker (works with paged AcpTurnsPage.meta). */
export interface AcpModelSessionMeta {
	agent: string;
	model?: string;
	configOptions?: AcpChatConfigOption[];
}

export interface AcpModelSelectProps {
	chat: AcpModelSessionMeta;
	magpie: { supported: boolean; currentModel: string | null; models: MagpieModelEntry[] } | null;
	busy: boolean;
	saving: boolean;
	onSetConfig: (configId: string, value: string) => void;
	onSetMagpieModel: (model: string) => void;
}

interface SelectableModelItem {
	key: string;
	group: string;
	label: string;
	current: boolean;
	free?: boolean;
	onSelect: () => void;
}

interface MagpieModeConfig {
	mode: AcpMagpieModelMode;
	models: string[];
}

const DEFAULT_MODE_CONFIG: MagpieModeConfig = { mode: "native", models: [] };

let cachedCapabilities: AcpAgentCapabilities[] | null = null;
let inflightCapabilities: Promise<AcpAgentCapabilities[]> | null = null;

export function fetchAcpCapabilities(force = false): Promise<AcpAgentCapabilities[]> {
	if (!force && cachedCapabilities) return Promise.resolve(cachedCapabilities);
	if (inflightCapabilities) return inflightCapabilities;
	inflightCapabilities = fetch("/api/acp/capabilities")
		.then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
		.then((data: AcpCapabilitiesResponse) => {
			cachedCapabilities = Array.isArray(data.agents) ? data.agents : [];
			inflightCapabilities = null;
			return cachedCapabilities;
		})
		.catch(() => {
			inflightCapabilities = null;
			return [];
		});
	return inflightCapabilities;
}

export function AcpModelSelect({ chat, magpie, busy, saving, onSetConfig, onSetMagpieModel }: AcpModelSelectProps) {
	const { t, locale } = useI18n();
	const [open, setOpen] = useState(false);
	const [magpieSetting, setMagpieSetting] = useState<MagpieModeConfig>(DEFAULT_MODE_CONFIG);
	const [agentCapabilities, setAgentCapabilities] = useState<AcpAgentCapabilities | null>(null);

	const refreshSetting = useCallback(() => {
		fetch("/api/settings")
			.then((res) => (res.ok ? res.json() : null))
			.then((data) => {
				const all: AcpMagpieSettings | undefined = data?.acpMagpie;
				const found = all?.[chat.agent] as Partial<MagpieModeConfig> | undefined;
				const mode: AcpMagpieModelMode = found?.mode === "override" || found?.mode === "append" ? found.mode : "native";
				setMagpieSetting({ mode, models: Array.isArray(found?.models) ? found.models : [] });
			})
			.catch(() => setMagpieSetting(DEFAULT_MODE_CONFIG));
	}, [chat.agent]);

	const refreshCapabilities = useCallback((force = false) => {
		fetchAcpCapabilities(force).then((all) => {
			setAgentCapabilities(all.find((entry) => entry.agentId === chat.agent) ?? null);
		});
	}, [chat.agent]);

	useEffect(() => {
		refreshSetting();
		refreshCapabilities();
		const onChanged = () => {
			refreshSetting();
			refreshCapabilities(true);
		};
		window.addEventListener("app:settings-changed", onChanged);
		return () => window.removeEventListener("app:settings-changed", onChanged);
	}, [refreshSetting, refreshCapabilities]);

	const magpieSupported = Boolean(agentCapabilities?.magpie.supported);
	// An explicit unsupported signal from the backend disables Magpie; before capabilities load, fall back
	// to the backend's magpie-agent probe so we never flash unsupported models for agents like agy.
	const canOfferMagpie = agentCapabilities ? magpieSupported : Boolean(magpie?.supported);
	const effectiveMode: AcpMagpieModelMode = canOfferMagpie ? magpieSetting.mode : "native";

	const options = chat.configOptions ?? [];
	const modelOpt =
		options.find((option) => option.id === "model" && option.type === "select") ??
		options.find((option) => option.category === "model" && option.type === "select");

	const labelOf = (value: string): string => {
		const found = modelOpt ? (modelOpt.options ?? []).find((o) => o.value === value) : undefined;
		if (found) return found.name || found.value;
		if (magpie?.models) {
			const m = magpie.models.find((entry) => entry.id === value);
			if (m) return m.name || m.id;
		}
		if (value.startsWith("magpie/")) return value;
		const slash = value.lastIndexOf("/");
		const base = slash >= 0 ? value.slice(slash + 1) : value;
		const colon = base.lastIndexOf(":");
		return colon > 0 ? base.slice(0, colon) : base;
	};

	const officialValues = useMemo(() => {
		if (!modelOpt) return [] as string[];
		return (modelOpt.options ?? []).map((option) => option.value);
	}, [modelOpt]);

	const groups = useMemo(() => {
		const result = new Map<string, MagpieModelEntry[]>();
		for (const model of magpie?.models ?? []) {
			const idx = model.id.indexOf("/");
			const group = idx > 0 ? model.id.slice(0, idx) : "other";
			const list = result.get(group) ?? [];
			list.push(model);
			result.set(group, list);
		}
		return result;
	}, [magpie]);

	const visibleMagpieGroups = useMemo(() => {
		if (effectiveMode === "native") return [] as Array<[string, MagpieModelEntry[]]>;
		if (effectiveMode === "override") return Array.from(groups.entries());
		const selected = new Set(magpieSetting.models);
		const filtered = new Map<string, MagpieModelEntry[]>();
		for (const [group, models] of groups) {
			const kept = models.filter((model) => selected.has(model.id));
			if (kept.length > 0) filtered.set(group, kept);
		}
		return Array.from(filtered.entries());
	}, [effectiveMode, groups, magpieSetting.models]);

	const extraCustomModels = useMemo(() => {
		if (effectiveMode !== "append") return [] as string[];
		const inCatalog = new Set((magpie?.models ?? []).map((model) => model.id));
		return magpieSetting.models.filter((id) => !inCatalog.has(id) && !officialValues.includes(id));
	}, [effectiveMode, magpie, magpieSetting.models, officialValues]);

	// When a chat currently sits on a Magpie model but Magpie support is unavailable (e.g. agy),
	// show that clearly instead of pretending the native model is active.
	const currentValue = modelOpt && typeof modelOpt.currentValue === "string" ? modelOpt.currentValue : chat.model;
	const magpieCurrentLabel =
		effectiveMode === "override" ? t("acp.model.official") : labelOf(magpieSetting.models[0] || magpie?.currentModel || "");
	const currentLabel = useMemo(() => {
		if (currentValue && officialValues.includes(currentValue)) {
			if (effectiveMode === "override" && magpieCurrentLabel) return magpieCurrentLabel;
			return labelOf(currentValue);
		}
		if (currentValue) return labelOf(currentValue);
		if (magpie?.currentModel) return labelOf(magpie.currentModel);
		return t("acp.model.fallback");
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [currentValue, effectiveMode, officialValues, magpie?.currentModel, magpie?.models, locale]);

	const canHotSwitchModel = useCallback(
		(value: string) => {
			if (officialValues.includes(value)) return true;
			const support = agentCapabilities?.magpie.hotSwitch;
			return support === "always" || (support === "listed-only" && officialValues.includes(value));
		},
		[agentCapabilities, officialValues],
	);

	const selectMagpieModel = useCallback(
		(modelId: string) => {
			setOpen(false);
			if (!agentCapabilities?.magpie.fallbackResetsSession) {
				onSetMagpieModel(modelId);
				return;
			}
			const needsRestart = !canHotSwitchModel(modelId);
			if (needsRestart) {
				const ok = window.confirm(t("acp.model.confirmSwitch", { agent: chat.agent, modelId }));
				if (!ok) return;
			}
			onSetMagpieModel(modelId);
		},
		[agentCapabilities, canHotSwitchModel, chat.agent, onSetMagpieModel, t],
	);

	const items = useMemo<SelectableModelItem[]>(() => {
		const list: SelectableModelItem[] = [];
		const showOfficial = effectiveMode !== "override" || officialValues.length === 0 || !canOfferMagpie;

		if (showOfficial) {
			for (const value of officialValues) {
				list.push({
					key: `native:${value}`,
					group: t("acp.model.nativeGroup"),
					label: labelOf(value),
					current: value === currentValue && effectiveMode !== "override",
					onSelect: () => {
						setOpen(false);
						if (modelOpt) onSetConfig(modelOpt.id, value);
					},
				});
			}
		}

		for (const [group, models] of visibleMagpieGroups) {
			for (const model of models) {
				list.push({
					key: `magpie:${model.id}`,
					group,
					label: model.name || labelOf(model.id),
					current: effectiveMode === "override" && model.id === magpieCurrentLabel,
					free: model.free === true,
					onSelect: () => selectMagpieModel(model.id),
				});
			}
		}

		for (const id of extraCustomModels) {
			list.push({
				key: `custom:${id}`,
				group: t("acp.model.customGroup"),
				label: labelOf(id),
				current: false,
				onSelect: () => selectMagpieModel(id),
			});
		}
		return list;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [effectiveMode, officialValues, currentValue, visibleMagpieGroups, extraCustomModels, magpieCurrentLabel, modelOpt, selectMagpieModel, onSetConfig, canOfferMagpie, t]);

	const grouped = useMemo(() => {
		const map = new Map<string, SelectableModelItem[]>();
		for (const item of items) {
			const list = map.get(item.group) ?? [];
			list.push(item);
			map.set(item.group, list);
		}
		return Array.from(map.entries());
	}, [items]);

	if (!modelOpt && !magpie?.supported) return null;

	return (
		<div style={{ position: "relative", display: "inline-flex" }}>
			<button
				type="button"
				className="acpv-badge"
				disabled={busy || saving || items.length === 0}
				title={
					!canOfferMagpie && agentCapabilities
						? (() => {
								const noteCode = agentCapabilities.magpie.noteCode;
								const key = noteCode ? `acp.note.${noteCode}` : "";
								return key && hasMessage(key) ? t((key) as MessageKey, { agentName: agentCapabilities.agentName }) : agentCapabilities.magpie.note;
							})()
						: t("acp.model.switchTitle")
				}
				onClick={() => {
					if (!open) {
						refreshSetting();
						refreshCapabilities(true);
					}
					setOpen((value) => !value);
				}}
				style={{ cursor: busy || saving || items.length === 0 ? "default" : "pointer", opacity: busy || saving ? 0.7 : 1 }}
			>
				<span>{saving ? t("acp.model.switching") : currentLabel}</span>
				<span style={{ opacity: 0.7 }}>▾</span>
			</button>
			{open && (
				<>
					<div
						style={{ position: "fixed", inset: 0, zIndex: 40 }}
						onClick={() => setOpen(false)}
					/>
					<div
						style={{
							position: "absolute",
							bottom: "calc(100% + 6px)",
							left: 0,
							zIndex: 41,
							minWidth: 220,
							maxWidth: 320,
							maxHeight: 360,
							overflowY: "auto",
							background: "var(--bg-elevated, var(--bg-panel, #1e1e24))",
							border: "1px solid var(--border, #333)",
							borderRadius: 8,
							boxShadow: "0 8px 28px rgba(0,0,0,0.35)",
							padding: 4,
						}}
					>
						{!canOfferMagpie && agentCapabilities && (
							<div style={{ padding: "6px 10px", fontSize: 11, opacity: 0.72, borderBottom: "1px solid var(--border, #333)", marginBottom: 4 }}>
								{agentCapabilities.magpie.supported === false ? t("acp.model.nativeOnlyNoMagpie") : t("acp.model.nativeOnly")}
							</div>
						)}
						{grouped.map(([group, groupItems]) => (
							<div key={group} style={{ marginBottom: 2 }}>
								<div style={{ padding: "5px 10px 3px", fontSize: 11, opacity: 0.6 }}>{group}</div>
								{groupItems.map((item) => (
									<button
										key={item.key}
										type="button"
										onClick={item.onSelect}
										style={{
											display: "flex",
											alignItems: "center",
											width: "100%",
											padding: "6px 10px",
											gap: 8,
											border: "none",
											background: item.current ? "var(--bg-hover, rgba(255,255,255,0.08))" : "transparent",
											color: "inherit",
											textAlign: "left",
											fontSize: 12.5,
											borderRadius: 5,
											cursor: "pointer",
										}}
										onMouseEnter={(e) => {
											if (!item.current) e.currentTarget.style.background = "var(--bg-hover, rgba(255,255,255,0.06))";
										}}
										onMouseLeave={(e) => {
											if (!item.current) e.currentTarget.style.background = "transparent";
										}}
									>
										<span style={{ width: 12, opacity: 0.85 }}>{item.current ? "✓" : ""}</span>
										<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.label}</span>
										{item.free && (
											<span title={t("acp.model.freeTitle")} aria-label={t("acp.model.freeTitle")} style={{ color: "var(--green)", display: "inline-flex", flexShrink: 0 }}>
												<Icon name="zap" size={11} />
											</span>
										)}
									</button>
								))}
							</div>
						))}
					</div>
				</>
			)}
		</div>
	);
}
