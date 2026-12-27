import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientHost } from "@app/plugin-sdk";
import type { PluginInfo } from "@app/protocol";
import { registerPluginSlot, getPluginSlotEntries, clearPluginSlots } from "./client-registry";
import { ClientRuntime } from "./runtime";
import { PluginLoader } from "./loader";
import { PluginMountHost } from "./PluginSlotHost";
import { listMentionProviders } from "../features/chat/composer-registry";

const hookHarness = vi.hoisted(() => ({
	current: null as null | {
		refs: unknown[];
		states: unknown[];
		cleanups: Array<(() => void) | undefined>;
		refIdx: number;
		stateIdx: number;
	},
}));

vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return {
		...actual,
		useRef: <T,>(init: T) => {
			const h = hookHarness.current!;
			const i = h.refIdx++;
			if (!(i in h.refs)) h.refs[i] = { current: init };
			return h.refs[i];
		},
		useState: <T,>(init: T) => {
			const h = hookHarness.current!;
			const i = h.stateIdx++;
			if (!(i in h.states)) h.states[i] = init;
			const setState = (v: unknown) => {
				h.states[i] = typeof v === "function" ? (v as (p: unknown) => unknown)(h.states[i]) : v;
			};
			return [h.states[i], setState];
		},
		useEffect: (fn: () => void | (() => void)) => {
			const h = hookHarness.current!;
			h.cleanups.push(fn() as (() => void) | undefined);
		},
	};
});

afterEach(() => {
	clearPluginSlots();
	vi.restoreAllMocks();
});

function makeInfo(overrides: Partial<PluginInfo> = {}): PluginInfo {
	return {
		id: "p1",
		enabled: true,
		status: "active",
		epoch: 1,
		hasServer: false,
		hasClient: true,
		tools: [],
		manifest: {
			id: "p1",
			name: "P1",
			version: "1.0.0",
			permissions: ["ui:slots", "ui:commands"],
			contributes: {
				slots: [{ slot: "bottombar" }],
			},
		} as unknown as PluginInfo["manifest"],
		...overrides,
	};
}

/** Run PluginMountHost's useEffect synchronously without DOM renderer. */
function renderMountHost(props: Parameters<typeof PluginMountHost>[0]) {
	const h = {
		refs: [{ current: { tagName: "SPAN" } as unknown as HTMLElement }],
		states: [] as unknown[],
		cleanups: [] as Array<(() => void) | undefined>,
		refIdx: 0,
		stateIdx: 0,
	};
	hookHarness.current = h;
	const rendered = PluginMountHost(props);
	hookHarness.current = null;
	return {
		get error() {
			return h.states[0] as string | null;
		},
		rendered,
		unmount: () => h.cleanups.forEach((fn) => fn?.()),
	};
}

describe("frontend plugin runtime lifecycle", () => {
	it("does not unregister a newer slot registration with the same id", () => {
		const slot = { slot: "bottombar" as const, render: () => null };
		const dispose1 = registerPluginSlot({ ...slot, id: "ext:p1:m1" });
		const dispose2 = registerPluginSlot({ ...slot, id: "ext:p1:m1" });
		dispose1();
		expect(getPluginSlotEntries()).toHaveLength(1);
		dispose2();
		expect(getPluginSlotEntries()).toHaveLength(0);
	});

	it("contains synchronous mount errors without rethrowing and runs returned cleanup", () => {
		const onError = vi.fn();
		const failed = renderMountHost({
			mount: () => {
				throw new Error("mount boom");
			},
			onError,
		});
		expect(failed.error).toContain("mount boom");
		expect(onError).toHaveBeenCalledWith("mount boom");
		expect(() => failed.unmount()).not.toThrow();

		const cleanup = vi.fn();
		const ok = renderMountHost({ mount: () => cleanup });
		expect(cleanup).not.toHaveBeenCalled();
		ok.unmount();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("namespaces mention provider ids by plugin id and rejects empty ids", async () => {
		let captured: ClientHost | null = null;
		const importer = async () => ({
			default: {
				activate: (host: ClientHost) => {
					captured = host;
					host.commands!.registerMention({
						id: "items",
						label: "P1 Items",
						search: async () => [],
					});
				},
			},
		});
		const runtime = new ClientRuntime(importer);
		await runtime.activate(makeInfo());
		const ids = listMentionProviders().map((p) => p.id);
		expect(ids).toContain("p1:items");
		expect(captured!.commands).toBeDefined();
		expect(() =>
			captured!.commands!.registerMention({ id: "  ", search: async () => [] }),
		).toThrow();

		await runtime.deactivate("p1");
		expect(listMentionProviders().some((p) => p.id === "p1:items")).toBe(false);
	});

	it("stops retrying failed (id, epoch) imports until epoch changes and deactivates stale client when hasClient=false", async () => {
		const importer = vi.fn(async () => {
			throw new Error("network down");
		});
		const runtime = new ClientRuntime(importer);
		const loader = new PluginLoader(runtime, async () => [makeInfo()]);
		await loader.apply([makeInfo()]);
		await loader.apply([makeInfo()]);
		expect(importer).toHaveBeenCalledTimes(1);

		importer.mockResolvedValueOnce({ default: { activate: () => {} } } as never);
		await loader.apply([makeInfo({ epoch: 2 })]);
		expect(importer).toHaveBeenCalledTimes(2);
		expect(runtime.isActive("p1", 2)).toBe(true);

		await loader.apply([makeInfo({ epoch: 2, hasClient: false })]);
		expect(runtime.isActive("p1", 2)).toBe(false);
	});
});
