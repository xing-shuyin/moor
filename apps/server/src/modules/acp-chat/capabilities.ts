import type { AcpAgentCapabilities, AcpModelHotSwitchSupport } from "@app/protocol";

export interface AcpAgentDescriptor {
	id: string;
	name?: string;
}

/**
 * Per-agent model capability overrides for ACP sessions.
 *
 * Why not assume every agent behaves like Claude Code?
 * - `claude` / `codex` / `kimi`: Magpie rewrites the agent's config (env / config.toml). Already-running
 *   workers keep the old config in memory, so Magpie model IDs that are not in the live `configOptions`
 *   require restarting the worker (which starts a fresh ACP session).
 * - `agy` (Antigravity): `agy acp` only accepts its built-in model IDs (`Unknown model ID` otherwise),
 *   ignores `--settings` and ignores customModels from `settings.json` in its ACP `configOptions`.
 *   Routing `agy acp` through Magpie via `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` only works when
 *   OAuth is not used and only for native model IDs, so Magpie model IDs cannot be used reliably.
 * - Unknown / custom agents: Magpie CLI does not know how to bind them (`magpie <agent>` is unsupported),
 *   so Magpie model switching is reported unsupported instead of silently mutating global config.
 */
const AGENT_MAGPIE_OVERRIDES: Record<
	string,
	{ supported: boolean; hotSwitch: AcpModelHotSwitchSupport; note: string }
> = {
	agy: {
		supported: false,
		hotSwitch: "never",
		note: "agy 的 ACP 模式仅接受内置模型 ID，且不支持通过 Magpie 配置切换第三方模型，已回退为仅使用原生模型。",
	},
};

export interface MagpieCapabilitySource {
	supportsAgent(agent: string): boolean;
}

export function getAcpAgentCapabilities(agent: AcpAgentDescriptor, magpie: MagpieCapabilitySource): AcpAgentCapabilities {
	const agentName = agent.name || agent.id;
	const magpieCliSupported = magpie.supportsAgent(agent.id);
	const override = AGENT_MAGPIE_OVERRIDES[agent.id];

	const nativeHotSwitch = override?.hotSwitch ?? "listed-only";

	return {
		agentId: agent.id,
		agentName,
		native: {
			supported: true,
			hotSwitch: nativeHotSwitch,
			requiresMagpieBind: false,
			fallback: "restart-worker",
			fallbackResetsSession: true,
			noteCode: nativeHotSwitch === "listed-only" ? "nativeListedOnly" : "nativeHotSwitch",
			note:
				nativeHotSwitch === "listed-only"
					? "官方模型优先通过 ACP 会话配置热切换；若模型不在当前会话可选列表中，需重启会话后生效（会开启新的 ACP 会话）。"
					: "支持在会话中切换官方模型。",
		},
		magpie: {
			supported: magpieCliSupported && (override ? override.supported : true),
			hotSwitch: override?.hotSwitch ?? (magpieCliSupported ? "listed-only" : "never"),
			magpieCliSupported,
			requiresMagpieBind: magpieCliSupported,
			fallback: magpieCliSupported && override?.supported !== false ? "restart-worker" : "none",
			fallbackResetsSession: magpieCliSupported && override?.supported !== false,
			noteCode: override && !override.supported ? "magpieAgyUnsupported" : !magpieCliSupported ? "magpieCliUnsupported" : "magpieListedOnly",
			note:
				override && !override.supported
					? override.note
					: !magpieCliSupported
						? `Magpie 暂不支持绑定 ${agentName}，此 Agent 仅提供原生模型。`
						: "选择 Magpie 模型时先写入 Magpie 绑定；当前会话已支持该模型则立即热切换，否则重启会话生效（会开启新的 ACP 会话）。",
		},
	};
}

export function getAcpCapabilities(agents: AcpAgentDescriptor[], magpie: MagpieCapabilitySource): AcpAgentCapabilities[] {
	return agents.map((agent) => getAcpAgentCapabilities(agent, magpie));
}

export type MagpieSwitchMethod = "hot-config" | "restart-bind" | "unsupported";

export interface MagpieSwitchPlan {
	method: MagpieSwitchMethod;
	/** Whether `magpie <agent> <model>` must run before applying. */
	bindViaCli: boolean;
	/** Config option id to use for hot switch (when applicable). */
	configId?: string;
}

/**
 * Decide how to apply a model selection on a chat according to the capability table.
 * - Native models (present in `model` configOption) always try hot switch first.
 * - Magpie models try hot switch only when `magpie.hotSwitch === "always"` or the model is advertised
 *   in live `configOptions`; otherwise fall back per `magpie.fallback`.
 */
export function planMagpieModelSwitch(input: {
	capabilities: AcpAgentCapabilities;
	model: string;
	configOptions?: Array<{ id: string; category?: string | null; currentValue?: unknown; options?: Array<{ value: string }> }>;
}): MagpieSwitchPlan {
	const { capabilities, model, configOptions } = input;
	const normalizedModel = model.trim();
	if (!normalizedModel) return { method: "unsupported", bindViaCli: false };

	const modelOption =
		configOptions?.find((option) => option.id === "model") ??
		configOptions?.find((option) => option.category === "model");
	const advertisedValues = new Set((modelOption?.options ?? []).map((option) => option.value));
	const isAdvertised = advertisedValues.has(normalizedModel);

	const magpieCap = capabilities.magpie;
	if (!magpieCap.magpieCliSupported) {
		return { method: "unsupported", bindViaCli: false };
	}
	if (!magpieCap.supported) {
		// Magpie models are not supported on this agent (e.g. agy): never run Magpie bind or Magpie-driven restart.
		// Only native models advertised by the live ACP session may switch hot.
		if (isAdvertised) {
			return {
				method: "hot-config",
				bindViaCli: false,
				...(modelOption ? { configId: modelOption.id } : {}),
			};
		}
		return { method: "unsupported", bindViaCli: false };
	}

	if (isAdvertised) {
		return {
			method: "hot-config",
			bindViaCli: magpieCap.requiresMagpieBind,
			...(modelOption ? { configId: modelOption.id } : {}),
		};
	}

	if (magpieCap.hotSwitch === "always") {
		return {
			method: "hot-config",
			bindViaCli: magpieCap.requiresMagpieBind,
			...(modelOption ? { configId: modelOption.id } : {}),
		};
	}

	if (magpieCap.fallback === "restart-worker") {
		return { method: "restart-bind", bindViaCli: magpieCap.requiresMagpieBind };
	}

	return { method: "unsupported", bindViaCli: false };
}
