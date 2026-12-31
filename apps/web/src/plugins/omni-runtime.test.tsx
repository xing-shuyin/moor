// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { ClientRuntime } from "./runtime";
import { ClientCommandBus, ClientPipeline } from "./pipeline";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("Client Omni plugin extensions", () => {
	it("exposes cross-plugin command bus, ui:pipeline and overlay cleanup on dispose", async () => {
		const rt = new ClientRuntime(async () => ({
			default: {
				async activate(host: any) {
					host.commands.register("ping", (args: unknown) => `pong:${String(args)}`);
					host.pipeline.on("prompt:submit", (v: { text: string }) => ({ ...v, text: v.text + "!" }));
					host.ui.overlay((el: HTMLElement) => {
						const div = document.createElement("div");
						div.textContent = "overlay-ok";
						el.appendChild(div);
						return () => div.remove();
					});
				},
			},
		}));
		cleanups.push(() => rt.disposeAll());
		const handle = await rt.activate({
			id: "ui-omni",
			manifest: {
				id: "ui-omni",
				name: "UI Omni",
				version: "1.0.0",
				permissions: ["ui:commands", "ui:pipeline", "ui:notify"],
			},
			enabled: true,
			status: "active",
			epoch: 1,
			hasServer: false,
			hasClient: true,
			tools: [],
		});
		expect(handle?.status).toBe("active");
		expect(document.body.textContent).toContain("overlay-ok");
		await rt.deactivate("ui-omni");
		expect(document.querySelectorAll("[data-plugin-overlay]")).toHaveLength(0);
	});

	it("ClientPipeline runs sync & async chains and CommandBus invokes registered handlers", async () => {
		const p = new ClientPipeline();
		p.on<{ n: number }>("p", (v) => ({ n: v.n + 2 }), { priority: 10 });
		p.on<{ n: number }>("p", (v) => ({ n: v.n * 2 }), { priority: 20 });
		expect(await p.run("p", { n: 3 })).toEqual({ n: 10 });
		expect(p.runSync("p", { n: 1 })).toEqual({ n: 6 });

		const bus = new ClientCommandBus();
		const off = bus.register("math:add", (a: any) => a.x + a.y);
		expect(await bus.invoke("math:add", { x: 2, y: 5 })).toBe(7);
		off();
		await expect(bus.invoke("math:add", {})).rejects.toThrow();
	});
});
