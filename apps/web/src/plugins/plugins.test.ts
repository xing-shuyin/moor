import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientPlugin, ClientHost } from "@app/plugin-sdk";
import type { PluginInfo } from "@app/protocol";
import { ClientRuntime } from "./runtime";
import { PluginLoader } from "./loader";
import { getPluginSlotEntries, clearPluginSlots } from "./client-registry";
import { getSlashCommand, registerSlashCommand, listMentionProviders } from "../features/chat/composer-registry";

function makeInfo(overrides: Partial<PluginInfo> = {}): PluginInfo {
	return {
		id: "demo-plugin",
		manifest: {
			id: "demo-plugin",
			name: "Demo",
			version: "1.0.0",
			permissions: ["ui:slots", "ui:commands", "ui:notify", "events"],
			contributes: {
				slots: [{ slot: "bottombar" }],
				commands: [{ name: "demo-hello", description: "Hello command" }],
			},
		},
		enabled: true,
		status: "active",
		epoch: 1,
		hasServer: true,
		hasClient: true,
		tools: [],
		...overrides,
	};
}

afterEach(() => {
	clearPluginSlots();
});

describe("ClientRuntime permissions, guards and epoch lifecycle", () => {
	it("exposes domains by permissions and injects style with recyclable disposal", async () => {
		// 最小 DOM 桩，仅用于 injectStyle 断言（不依赖 jsdom）
		const appended: unknown[] = [];
		const styleEl = {
			setAttribute() {},
			textContent: "",
			remove() {
				const idx = appended.indexOf(styleEl);
				if (idx >= 0) appended.splice(idx, 1);
			},
		};
		vi.stubGlobal("document", { createElement: () => styleEl, head: { appendChild: (s: unknown) => appended.push(s) } });

		let received!: ClientHost;
		const fakeMod = {
			default: {
				activate: (host: ClientHost) => {
					received = host;
					host.ui!.injectStyle(".demo { color: red; }");
				},
			},
		};
		const runtime = new ClientRuntime(async () => fakeMod);
		try {
			const handle = await runtime.activate(makeInfo());
			expect(handle?.status).toBe("active");
			expect(received.slots).toBeDefined();
			expect(received.commands).toBeDefined();
			expect(received.events).toBeDefined();
			expect(appended).toHaveLength(1);
			// manifest 声明了 ui:notify，未声明其他无关域时不会凭空多出 tools/slots 之外的域
			await handle!.dispose();
			expect(appended).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("discards late async activation when epoch was superseded", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		let cleanups = 0;
		const slowMod = {
			default: {
				activate: async (host: ClientHost) => {
					host.effect(() => {
						cleanups++;
					});
					await gate;
					host.effect(() => {
						cleanups++;
					});
				},
			},
		};
		const runtime = new ClientRuntime(async () => slowMod);
		const pending = runtime.activate(makeInfo({ epoch: 1 }));
		// epoch 2 激活时会把 epoch 1 的实例标记 closed
		const fastRuntime2 = runtime.activate(makeInfo({ epoch: 2 }));
		release();
		const r1 = await pending;
		const r2 = await fastRuntime2;
		// slowMod 两个 promise 共享同一 gate，二者之一因 closed 自清理
		expect(r1).toBeNull();
		expect(cleanups).toBeGreaterThanOrEqual(2);
		await r2?.dispose();
	});

	it("enforces slot and command contributes whitelist and refuses overriding built-ins", async () => {
		const info = makeInfo();
		info.manifest!.contributes!.commands!.push({ name: "help", description: "builtin name" });
		const unregisterBuiltin = registerSlashCommand({ name: "help", description: "builtin", source: "builtin", run: () => false });
		const runtime = new ClientRuntime(async () => ({
			default: {
				activate: (host: ClientHost) => {
					expect(() => host.slots!.mount({ slot: "topbar.primary", id: "undeclared", mount: () => {} })).toThrow(/not declared/);
					expect(() => host.commands!.registerSlash({ name: "undeclared-cmd", description: "x", run: () => "x" })).toThrow(/not declared/);
					host.slots!.mount({ slot: "bottombar", id: "ok", mount: () => {} });
					// 内置同名命令不覆盖
					const disposeBuiltin = host.commands!.registerSlash({ name: "help", description: "override", run: () => "x" });
					disposeBuiltin();
					// 合法命令可注册并回收
					const disposeCmd = host.commands!.registerSlash({ name: "demo-hello", description: "hi", run: () => "ok" });
					expect(getSlashCommand("demo-hello")?.source).toBe("plugin");
					disposeCmd();
					expect(getSlashCommand("demo-hello")).toBeUndefined();
				},
			},
		}));
		const h = await runtime.activate(info);
		expect(getPluginSlotEntries().some((e) => e.id === "ext:demo-plugin:ok")).toBe(true);
		expect(getSlashCommand("help")?.description).toBe("builtin");
		unregisterBuiltin();
		await h!.dispose();
		expect(getPluginSlotEntries()).toHaveLength(0);
		expect(listMentionProviders().some((m) => m.id === "demo-hello")).toBe(false);
	});

	it("isolates event callbacks by pluginId and epoch", async () => {
		const events: unknown[] = [];
		const runtime = new ClientRuntime(async () => ({
			default: {
				activate: (host: ClientHost) => {
					host.events!.on("tick", (p) => events.push(p));
				},
			},
		}));
		const h = await runtime.activate(makeInfo({ epoch: 5 }));
		runtime.dispatchEvent("demo-plugin", 99, "tick", { old: true });
		runtime.dispatchEvent("other-plugin", 5, "tick", { other: true });
		runtime.dispatchEvent("demo-plugin", 5, "tick", { good: true });
		expect(events).toEqual([{ good: true }]);
		await h!.dispose();
		runtime.dispatchEvent("demo-plugin", 5, "tick", { afterDispose: true });
		expect(events).toEqual([{ good: true }]);
	});
});

describe("PluginLoader snapshot reconcile", () => {
	it("treats server snapshot as single source of truth and drops out-of-order responses", async () => {
		const activated: string[] = [];
		const runtime = new ClientRuntime(async () => ({
			default: {
				activate: () => {
					activated.push("activated");
				},
			},
		}));
		const snapshots: PluginInfo[][] = [[makeInfo({ epoch: 1 })]];
		let call = 0;
		const resolvers: Array<(v: PluginInfo[]) => void> = [];
		const loader = new PluginLoader(runtime, () => {
			call++;
			if (call === 1) {
				// 第一个慢请求挂起，第二个快请求先返回
				return new Promise((resolve) => {
					resolvers.push(resolve);
				});
			}
			return Promise.resolve(snapshots[call - 1] ?? []);
		});

		const p1 = loader.reconcileNow();
		snapshots[1] = [makeInfo({ epoch: 2 })];
		const p2 = loader.reconcileNow();
		expect(await p2).toBe(true);
		resolvers[0]?.([makeInfo({ epoch: 1 })]);
		expect(await p1).toBe(false); // 慢响应过期被丢弃
		expect(runtime.isActive("demo-plugin", 2)).toBe(true);
		expect(runtime.isActive("demo-plugin", 1)).toBe(false);

		// 停用插件后 reconcile 触发 dispose
		snapshots[2] = [makeInfo({ epoch: 2, enabled: false, status: "disabled" })];
		await loader.reconcileNow();
		expect(runtime.isActive("demo-plugin", 2)).toBe(false);
		expect(activated.length).toBe(1);
	});
});
