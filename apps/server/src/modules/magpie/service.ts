import type {
	AddMagpieProviderInput,
	MagpieModel,
	MagpiePreset,
	MagpieProvider,
	MagpieProviderModel,
	MagpieQuotaCard,
	MagpieStatus,
} from "@app/protocol";
import type { EventBus } from "../../infra/events.js";
import { HttpError, badRequest, describeError } from "../../infra/errors.js";
import { execEnv } from "../../infra/exec-env.js";
import { locateMagpieBinary, runMagpie } from "./cli.js";
import {
	fetchGatewayModels,
	fetchGatewayQuotas,
	magpieConfigDir,
	probeGateway,
	resolveGatewayUrl,
	startGatewayProcess,
} from "./gateway.js";
import { installMagpie } from "./install.js";
import { cliErrorText, parsePresetsOutput, parseProvidersOutput, parseQuotaCards } from "./parse.js";
import { buildProviderModels } from "./providers.js";

export interface MagpieServiceOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

export class MagpieService {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private installing: Promise<void> | null = null;
	private installError: string | null = null;
	private cachedVersion: string | null = null;
	private modelsCache: { at: number; url: string; models: MagpieModel[] } | null = null;
	private quotasCache: { at: number; cards: MagpieQuotaCard[] } | null = null;

	constructor(
		private readonly events: EventBus,
		options: MagpieServiceOptions = {},
	) {
		this.env = options.env ?? execEnv();
		this.platform = options.platform ?? process.platform;
	}

	/** Detect magpie, auto-install when missing, and make sure the gateway is up. Never throws. */
	async init(): Promise<void> {
		try {
			const binary = this.locate();
			if (!binary) {
				await this.install();
				return;
			}
			await this.ensureGateway(binary);
		} catch (error) {
			this.installError = describeError(error);
			this.changed();
		}
	}

	/** Ensure binary + gateway + model catalog are usable before a chat turn. Throws HttpError when not. */
	async ensureReady(): Promise<{ baseUrl: string; models: MagpieModel[] }> {
		let binary = this.locate();
		if (!binary) {
			if (!this.installing) await this.install().catch(() => {});
			else await this.installing.catch(() => {});
			binary = this.locate();
		}
		if (!binary) {
			throw new HttpError(
				503,
				this.installError || "未找到 magpie 可执行文件：请先在「模型供应商」安装 magpie 或确认它已加入 PATH",
				"magpie_unavailable",
			);
		}
		const url = resolveGatewayUrl(this.env);
		if (!(await probeGateway(url))) {
			const started = await this.ensureGateway(binary);
			if (!started) {
				throw new HttpError(
					503,
					`magpie CLI 已找到（${binary}），但模型网关没有运行：请检查 ${url} 是否可访问，或重启 magpie 网关后重试`,
					"magpie_gateway_down",
				);
			}
		}
		const models = await this.listModels(false);
		return { baseUrl: url, models };
	}

	async getStatus(): Promise<MagpieStatus> {
		const binaryPath = this.locate();
		const url = resolveGatewayUrl(this.env);
		const hello = binaryPath || (await probeGateway(url)) ? await probeGateway(url) : null;
		let models: MagpieModel[] = [];
		if (hello) {
			try {
				models = await this.listModels(false);
			} catch {
				models = [];
			}
		}
		let version: string | null = this.cachedVersion;
		if (!version && binaryPath) {
			const res = await runMagpie(binaryPath, ["version"], { env: this.env, timeoutMs: 8000 });
			const match = `${res.stdout}`.match(/magpie\s+(\S+)/);
			if (res.code === 0 && match) {
				version = match[1]!;
				this.cachedVersion = version;
			}
		}
		return {
			installed: Boolean(binaryPath),
			binaryPath,
			version,
			gatewayRunning: Boolean(hello),
			gatewayUrl: url,
			gatewayVersion: hello?.version ?? null,
			models,
			installing: Boolean(this.installing),
			installSupported: this.platform !== "win32" ? true : true,
			error: this.installError,
		};
	}

	async install(): Promise<MagpieStatus> {
		if (this.locate()) return this.getStatus();
		if (!this.installing) {
			this.installing = (async () => {
				this.installError = null;
				this.changed();
				try {
					await installMagpie({ env: this.env, platform: this.platform });
					const binary = this.locate();
					if (binary) await this.ensureGateway(binary);
				} catch (error) {
					this.installError = describeError(error);
					throw error;
				} finally {
					this.installing = null;
					this.changed();
				}
			})();
		}
		try {
			await this.installing;
		} catch (error) {
			const message = describeError(error);
			throw new HttpError(500, `magpie installation failed: ${message}`, "magpie_install_failed");
		}
		return this.getStatus();
	}

	async startGateway(): Promise<MagpieStatus> {
		const binary = this.requireBinary();
		const ok = await this.ensureGateway(binary);
		if (!ok) throw new HttpError(500, "could not start the magpie gateway", "magpie_gateway_failed");
		return this.getStatus();
	}

	/** Whether magpie manages this agent id (used by ACP chat model replacement). */
	supportsAgent(agent: string): boolean {
		return agent === "claude" || agent === "codex" || agent === "agy" || agent === "kimi";
	}

	/** Current model magpie configured for an agent, parsed from `magpie <agent> model`. */
	async getAgentModel(agent: string): Promise<string | null> {
		if (!this.supportsAgent(agent)) return null;
		const res = await this.cli([agent, "model"], undefined, 15_000);
		const line = res.stdout
			.split(/\r?\n/)
			.map((item) => item.trim())
			.find((item) => /\bmodel\b/i.test(item));
		if (!line) return null;
		const index = line.search(/\bmodel\b/i);
		const value = line.slice(index + "model".length).trim();
		return value || null;
	}

	/** Replace an agent's model through magpie (`magpie <agent> <model>`), e.g. `magpie claude <model>`. */
	async setAgentModel(agent: string, model: string): Promise<string> {
		if (!this.supportsAgent(agent)) throw badRequest(`magpie does not manage agent "${agent}"`);
		const value = model.trim();
		if (!value || /\s/.test(value) || value.startsWith("-")) throw badRequest("Invalid magpie model id");
		await this.cli([agent, value], undefined, 60_000);
		return value;
	}

	async listModels(force: boolean): Promise<MagpieModel[]> {
		const url = resolveGatewayUrl(this.env);
		const fresh = force ? null : this.modelsCache;
		if (fresh && fresh.url === url && Date.now() - fresh.at < 10_000) return fresh.models;
		try {
			const models = await fetchGatewayModels(url);
			this.modelsCache = { at: Date.now(), url, models };
			return models;
		} catch {
			return this.modelsCache?.models ?? [];
		}
	}

	/**
	 * Current quota windows of every provider account (`magpie quota`).
	 * Served by the gateway (`/v1/magpie/quotas`, which polls providers live) with a short cache,
	 * falling back to the CLI when the gateway is unreachable. Reading the providers takes seconds,
	 * so callers share one cached read instead of hitting the providers per render.
	 */
	async listQuotas(force: boolean): Promise<MagpieQuotaCard[]> {
		const fresh = force ? null : this.quotasCache;
		if (fresh && Date.now() - fresh.at < 60_000) return fresh.cards;
		let gatewayError: unknown = null;
		let cards: MagpieQuotaCard[] | null = null;
		try {
			cards = await fetchGatewayQuotas(resolveGatewayUrl(this.env));
		} catch (error) {
			gatewayError = error;
		}
		if (!cards) {
			try {
				cards = await this.quotasFromCli();
			} catch (error) {
				if (this.quotasCache) return this.quotasCache.cards;
				throw new HttpError(
					503,
					`读取额度失败：${describeError(gatewayError)}；CLI 回退也失败：${describeError(error)}`,
					"magpie_quotas_failed",
				);
			}
		}
		this.quotasCache = { at: Date.now(), cards };
		return cards;
	}

	/** `magpie quota --json`, tolerating the log lines magpie prints before the JSON body. */
	private async quotasFromCli(): Promise<MagpieQuotaCard[]> {
		const res = await this.cli(["quota", "--json"], undefined, 60_000);
		const output = res.stdout;
		const start = output.search(/[[{]/);
		if (start < 0) throw new Error(`magpie quota --json 没有输出 JSON（${output.trim().slice(0, 200)}）`);
		return parseQuotaCards(JSON.parse(output.slice(start)));
	}

	async listPresets(): Promise<MagpiePreset[]> {
		const res = await this.cli(["presets"]);
		return parsePresetsOutput(res.stdout);
	}

	async addProvider(preset: string, key?: string): Promise<{ ok: true; message: string }> {
		if (!/^[a-z0-9][a-z0-9._-]*$/i.test(preset)) throw badRequest("Invalid preset id");
		const args = ["provider", "add", preset];
		if (key) args.push("-");
		const res = await this.cli(args, key ? `${key}\n` : undefined);
		await this.invalidateModels();
		return { ok: true, message: `${(res.stdout || res.stderr).trim()}\n`.trim() || `Provider added: ${preset}` };
	}

	/** Add a custom (OpenAI-compatible or explicit-model) provider via `magpie provider add <name> url=… key=… models=…`. */
	async addCustomProvider(input: AddMagpieProviderInput): Promise<{ ok: true; message: string; providerId: string | null }> {
		const name = input.name?.trim() ?? "";
		const url = input.url?.trim() ?? "";
		if (!name || name.startsWith("-")) throw badRequest("Invalid custom provider name");
		if (!/^https?:\/\//i.test(url)) throw badRequest("Custom provider url must start with http:// or https://");
		const args = ["provider", "add", name, `url=${url}`];
		const key = input.key?.trim();
		if (key) args.push(`key=${key}`);
		const models = (input.models ?? []).map((item) => item.trim()).filter(Boolean);
		if (models.length > 0) args.push(`models=${models.join(",")}`);
		const res = await this.cli(args);
		await this.invalidateModels();
		const message = `${(res.stdout || res.stderr).trim()}\n`.trim() || `Provider added: ${name}`;
		const providerId = await this.findProviderIdByName(name);
		return { ok: true, message, providerId };
	}

	async getProviderModels(id: string): Promise<MagpieProviderModel[]> {
		await this.requireKnownProvider(id);
		return buildProviderModels(id, this.env);
	}

	/** Expose (`+model`) or hide (`-model`) one model on a provider; returns the updated provider catalog. */
	async setProviderModelExposed(id: string, model: string, exposed: boolean): Promise<MagpieProviderModel[]> {
		await this.requireKnownProvider(id);
		const trimmed = model.trim();
		if (!trimmed || /\s/.test(trimmed) || /^[+-]/.test(trimmed)) throw badRequest("Invalid model id");
		await this.cli(["provider", "models", id, `${exposed ? "+" : "-"}${trimmed}`]);
		await this.invalidateModels();
		return buildProviderModels(id, this.env);
	}

	async listProviders(): Promise<MagpieProvider[]> {
		const res = await this.cli(["providers"]);
		return parseProvidersOutput(res.stdout);
	}

	async removeProvider(id: string): Promise<{ ok: true; message: string }> {
		const res = await this.cli(["provider", "rm", id]);
		await this.invalidateModels();
		return { ok: true, message: (res.stdout || res.stderr).trim() || `Provider removed: ${id}` };
	}

	async testProvider(id: string): Promise<{ ok: boolean; message: string }> {
		const res = await this.cli(["provider", "test", id], undefined, 60_000);
		return { ok: res.code === 0, message: (res.stdout || res.stderr || cliErrorText(res)).trim() };
	}

	async syncModels(): Promise<{ ok: true; message: string }> {
		const res = await this.cli(["sync"], undefined, 60_000);
		await this.invalidateModels();
		return { ok: true, message: (res.stdout || res.stderr).trim() || "Model catalog refreshed." };
	}

	private async invalidateModels(): Promise<void> {
		this.modelsCache = null;
		// Give the running magpie gateway a moment to pick up the config change before callers re-read /v1/models.
		await new Promise((resolve) => setTimeout(resolve, 200));
		this.changed();
	}

	private async requireKnownProvider(id: string): Promise<void> {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw badRequest("Invalid provider id");
		const providers = await this.listProviders();
		if (!providers.some((item) => item.id === id)) {
			throw new HttpError(404, `magpie provider not found: ${id}`, "magpie_provider_not_found");
		}
	}

	private async findProviderIdByName(name: string): Promise<string | null> {
		try {
			const providers = await this.listProviders();
			return providers.find((item) => item.name === name)?.id ?? null;
		} catch {
			return null;
		}
	}

	private locate(): string | null {
		return locateMagpieBinary(this.env, this.platform);
	}

	private requireBinary(): string {
		const binary = this.locate();
		if (!binary) throw new HttpError(409, "magpie is not installed yet", "magpie_not_installed");
		return binary;
	}

	private async ensureGateway(binary: string): Promise<boolean> {
		const url = resolveGatewayUrl(this.env);
		if (await probeGateway(url)) return true;
		const ok = await startGatewayProcess(binary, this.env);
		this.changed();
		return ok;
	}

	private async cli(args: string[], input?: string, timeoutMs = 30_000) {
		const binary = this.requireBinary();
		const res = await runMagpie(binary, args, { env: this.env, input, timeoutMs });
		if (res.code !== 0) throw new HttpError(400, cliErrorText(res), "magpie_cli_failed");
		return res;
	}

	private changed(): void {
		this.events.publish({ channel: "magpie", type: "status_changed" });
	}
}

export { magpieConfigDir };
