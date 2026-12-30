/**
 * 测试专用 Magpie 适配器（放在 testkit，生产 MagpieService 源码不含任何测试分支）：
 * 继承 MagpieService 并通过多态覆盖所有会探测/拉起本机 CLI 的方法。
 * 对「读状态/读模型/改模型名」返回假网关数据；对「改本机 provider 配置」直接拒绝执行并抛错，
 * 防止测试悄悄调用本机真实 `magpie` CLI 修改用户真实配置。
 */
import type {
	AddMagpieProviderInput,
	MagpieModel,
	MagpiePreset,
	MagpieProvider,
	MagpieProviderModel,
	MagpieStatus,
} from "@app/protocol";
import { MagpieService } from "../src/modules/magpie/service.js";
import type { FakeGateway } from "./fake-gateway.js";
import type { EventBus } from "../src/infra/events.js";

export class FakeMagpieService extends MagpieService {
	constructor(private readonly fake: FakeGateway, events?: EventBus) {
		super(events ?? ({ publish() {} } as unknown as EventBus));
	}

	override async init(): Promise<void> {
		// 不探测/安装本机 magpie CLI
	}

	override async ensureReady(): Promise<{ baseUrl: string; models: MagpieModel[] }> {
		return { baseUrl: this.fake.baseUrl, models: this.fake.models };
	}

	override async listModels(_force: boolean): Promise<MagpieModel[]> {
		return this.fake.models;
	}

	override async getStatus(): Promise<MagpieStatus> {
		return {
			installed: true,
			binaryPath: "test-fake-gateway",
			version: "fake",
			gatewayRunning: true,
			gatewayUrl: this.fake.baseUrl,
			gatewayVersion: "fake-test",
			models: this.fake.models,
			installing: false,
			installSupported: false,
			error: null,
		} as MagpieStatus;
	}

	override async getAgentModel(_agent: string): Promise<string | null> {
		return null;
	}

	override async setAgentModel(_agent: string, model: string): Promise<string> {
		const value = model.trim();
		if (!value || /\s/.test(value) || value.startsWith("-")) throw new Error(`Invalid magpie model id: ${model}`);
		return value;
	}

	// —— 以下方法在生产实现中会执行 `magpie` CLI，测试中一律拦截，不碰本机 ——
	override async install(): Promise<MagpieStatus> { return this.getStatus(); }
	override async startGateway(): Promise<MagpieStatus> { return this.getStatus(); }
	override async syncModels(): Promise<{ ok: true; message: string }> { return { ok: true, message: "fake models synced" }; }

	override async listPresets(): Promise<MagpiePreset[]> { return []; }
	override async listProviders(): Promise<MagpieProvider[]> { return []; }

	private refuseCliWrite(action: string): never {
		throw new Error(`FakeMagpieService refuses to invoke local magpie CLI for "${action}" in tests`);
	}

	override async addProvider(_preset: string, _key?: string): Promise<{ ok: true; message: string }> { this.refuseCliWrite("addProvider"); }
	override async addCustomProvider(_input: AddMagpieProviderInput): Promise<{ ok: true; message: string; providerId: string | null }> { this.refuseCliWrite("addCustomProvider"); }
	override async removeProvider(_id: string): Promise<{ ok: true; message: string }> { this.refuseCliWrite("removeProvider"); }
	override async testProvider(_id: string): Promise<{ ok: boolean; message: string }> { return { ok: false, message: "fake provider not testable" }; }
	override async getProviderModels(_id: string): Promise<MagpieProviderModel[]> { this.refuseCliWrite("getProviderModels"); }
	override async setProviderModelExposed(_id: string, _model: string, _exposed: boolean): Promise<MagpieProviderModel[]> { this.refuseCliWrite("setProviderModelExposed"); }
}
