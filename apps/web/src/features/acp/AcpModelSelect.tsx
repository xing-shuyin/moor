import { useEffect, useMemo, useRef, useState } from "react";
import type { AcpChatConfigOption, AcpChatConfigOptionValue, AcpChatRecord, AcpMagpieAgentResponse, AcpMagpieModel } from "./types";
import { AcpIcon } from "./acp-ui";

interface SelectOption {
	id: string;
	name: string;
	description?: string;
	category?: string;
	type: "select";
	currentValue: string;
	options: AcpChatConfigOptionValue[];
}

function toSelectOption(option: AcpChatConfigOption | undefined): SelectOption | undefined {
	if (!option || option.type !== "select") return undefined;
	return {
		...option,
		type: "select",
		currentValue: typeof option.currentValue === "string" ? option.currentValue : "",
		options: option.options ?? [],
	};
}

function findModelOption(options: readonly AcpChatConfigOption[] | undefined): SelectOption | undefined {
	return toSelectOption(options?.find((option) => option.type === "select" && (option.category === "model" || option.id === "model")));
}

function findThoughtOption(options: readonly AcpChatConfigOption[] | undefined): SelectOption | undefined {
	return toSelectOption(
		options?.find(
			(option) =>
				option.type === "select" && (option.category === "thought_level" || option.id === "effort" || option.id === "reasoning_effort"),
		),
	);
}

function magpieModelLabel(model: AcpMagpieModel | undefined, modelId: string): string {
	if (model) return model.name || model.id;
	const stripped = modelId.replace(/\[\d+m\]$/i, "");
	const slash = stripped.lastIndexOf("/");
	return slash >= 0 ? stripped.slice(slash + 1) : stripped;
}

function matchingMagpieModel(models: readonly AcpMagpieModel[] | undefined, modelId: string): AcpMagpieModel | undefined {
	if (!models) return undefined;
	return models.find((model) => model.id === modelId) ?? models.find((model) => modelId === `${model.id}[1m]` || modelId.startsWith(`${model.id}[`));
}

export interface AcpModelSelectProps {
	chat: AcpChatRecord;
	magpie: AcpMagpieAgentResponse | null;
	/** True while the current turn is running/queued: model switching is disabled server-side too. */
	busy: boolean;
	/** True while a config / magpie request is in flight. */
	saving: boolean;
	onSetConfig: (configId: string, value: string) => void;
	onSetMagpieModel: (model: string) => void;
}

/**
 * ACP chat composer model selector: official ACP session `configOptions` (model + thought level)
 * plus magpie model replacement models. Mirrors the normal chat composer's compact chip menu.
 */
export function AcpModelSelect({ chat, magpie, busy, saving, onSetConfig, onSetMagpieModel }: AcpModelSelectProps) {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const disabled = busy || saving;

	useEffect(() => {
		if (!open) return;
		const onDown = (event: MouseEvent) => {
			if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	useEffect(() => {
		if (busy && open) setOpen(false);
	}, [busy, open]);

	const modelOption = useMemo(() => findModelOption(chat.configOptions), [chat.configOptions]);
	const thoughtOption = useMemo(() => findThoughtOption(chat.configOptions), [chat.configOptions]);
	const officialModels = modelOption?.options ?? [];
	const officialValues = useMemo(() => new Set(officialModels.map((option) => option.value)), [officialModels]);
	const magpieModels = magpie?.supported ? (magpie.models ?? []) : [];
	const magpieExtra = useMemo(() => magpieModels.filter((model) => !officialValues.has(model.id)), [magpieModels, officialValues]);
	const currentOfficial = officialModels.find((option) => option.value === modelOption?.currentValue);
	const magpieCurrent =
		magpie?.supported && magpie.currentModel && modelOption && magpie.currentModel !== modelOption.currentValue
			? magpie.currentModel
			: null;
	const magpieCurrentModel = matchingMagpieModel(magpieModels, magpieCurrent ?? "");
	const label = magpieCurrent
		? `magpie · ${magpieModelLabel(magpieCurrentModel, magpieCurrent)}`
		: currentOfficial?.name || (typeof modelOption?.currentValue === "string" ? modelOption.currentValue : "") || "模型";
	const title = busy
		? "当前回合运行中，结束后可切换模型"
		: saving
			? "正在切换模型…"
			: "切换模型（ACP 官方模型 / magpie 模型替换）";
	const hasAnyChoice = officialModels.length > 0 || magpieExtra.length > 0 || (thoughtOption?.options?.length ?? 0) > 0;
	const grouped = officialModels.some((option) => option.group);
	const hasUngrouped = grouped && officialModels.some((option) => !option.group);

	const pick = (configId: string, value: string, close: () => void) => {
		close();
		onSetConfig(configId, value);
	};

	const pickMagpie = (modelId: string, close: () => void) => {
		close();
		onSetMagpieModel(modelId);
	};

	return (
		<div className="acpv-model-select" ref={rootRef}>
			<button
				type="button"
				className={`acpv-model-trigger${open ? " open" : ""}${magpieCurrent ? " is-magpie" : ""}`}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={title}
				data-tip={title}
				disabled={disabled}
				onClick={() => setOpen((value) => !value)}
			>
				<AcpIcon name={magpieCurrent ? "spark" : "cpu"} size={12} />
				<span className="acpv-model-label">{saving ? "切换中…" : label}</span>
				<AcpIcon name="chevron" size={11} className={`acpv-model-chev${open ? " open" : ""}`} />
			</button>

			{open && (
				<div className="acpv-model-menu" role="menu" aria-label="ACP 模型选择">
					{modelOption && officialModels.length > 0 && (
						<section className="acpv-model-section">
							<div className="acpv-model-head">
								<span>官方模型</span>
								{modelOption.name && modelOption.name !== "Model" && <small>{modelOption.name}</small>}
							</div>
							<div className="acpv-model-list">
								{hasUngrouped && !officialModels[0]?.group && <div className="acpv-model-group">默认</div>}
								{officialModels.map((option, index) => {
									const showGroup =
										grouped &&
										option.group &&
										option.group !== officialModels[index - 1]?.group &&
										(index > 0 || officialModels[0]?.group);
									return (
										<div key={`${option.value}:${index}`}>
											{showGroup && <div className="acpv-model-group">{option.group}</div>}
											<button
												type="button"
												role="menuitemradio"
												aria-checked={option.value === modelOption.currentValue}
												className={`acpv-model-item${option.value === modelOption.currentValue ? " selected" : ""}`}
												title={option.description || option.value}
												onClick={() => pick(modelOption.id, option.value, () => setOpen(false))}
											>
												<span className="acpv-model-item-main">
													<span className="acpv-model-item-name">{option.name}</span>
													{option.description && <span className="acpv-model-item-desc">{option.description}</span>}
												</span>
												{option.value === modelOption.currentValue && (
													<span className="acpv-model-check">
														<AcpIcon name="check" size={12} />
													</span>
												)}
											</button>
										</div>
									);
								})}
							</div>
						</section>
					)}

					{magpie?.supported && (
						<section className="acpv-model-section acpv-model-magpie">
							<div className="acpv-model-head">
								<span>magpie 模型替换</span>
								{magpie.currentModel && <small title={magpie.currentModel}>{magpie.currentModel}</small>}
							</div>
							{magpieExtra.length > 0 ? (
								<div className="acpv-model-list">
									{magpieExtra.map((model) => {
										const selected = magpie.currentModel === model.id || (magpieCurrent ?? "").startsWith(`${model.id}[`);
										return (
											<button
												key={model.id}
												type="button"
												role="menuitemradio"
												aria-checked={selected}
												className={`acpv-model-item${selected ? " selected" : ""}`}
												title={`${model.id} · ${model.provider}`}
												onClick={() => pickMagpie(model.id, () => setOpen(false))}
											>
												<span className="acpv-model-item-main">
													<span className="acpv-model-item-name">{model.name || model.id}</span>
													<span className="acpv-model-item-desc">{model.provider}</span>
												</span>
												{selected && (
													<span className="acpv-model-check">
														<AcpIcon name="check" size={12} />
													</span>
												)}
											</button>
										);
									})}
								</div>
							) : (
								<div className="acpv-model-note">
									{magpieModels.length > 0 ? "官方模型列表已包含 magpie 模型，可直接在上方切换。" : "magpie 暂无可选模型。"}
								</div>
							)}
							<div className="acpv-model-foot">选择后通过 magpie 更新该 Agent 的模型设置；会话需要时会自动重建。</div>
						</section>
					)}

					{thoughtOption && thoughtOption.options && thoughtOption.options.length > 0 && (
						<section className="acpv-model-section acpv-model-thinking">
							<div className="acpv-model-head">
								<span>{thoughtOption.name || "思考强度"}</span>
							</div>
							<div className="acpv-model-chips" role="radiogroup" aria-label={thoughtOption.name || "思考强度"}>
								{thoughtOption.options.map((option) => {
									const selected = option.value === thoughtOption.currentValue;
									return (
										<button
											key={option.value}
											type="button"
											role="radio"
											aria-checked={selected}
											className={`acpv-model-chip${selected ? " selected" : ""}`}
											title={option.description || option.name}
											onClick={() => pick(thoughtOption.id, option.value, () => setOpen(false))}
										>
											{option.name}
										</button>
									);
								})}
							</div>
						</section>
					)}

					{!hasAnyChoice && (
						<div className="acpv-model-note">
							{magpie?.supported ? "当前会话尚未上报模型选项：发送一条消息完成初始化后即可切换。" : "当前 Agent 未提供可切换的模型选项。"}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
