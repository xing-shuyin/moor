import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INTERNAL_SERVICES, APP_PORTS, claimedServiceKeys, type AppPortId } from "./ports.js";

/**
 * 不变量 2「端口闭合」的守卫：
 * - 端口清单恰好八条（新增第九个通道必须先改 ports.ts 与设计文档）；
 * - ServiceMap 的每个键都被某个端口认领，或显式登记为内部协作服务；
 * - 源码里所有插件 `requires` / `inject` 只引用已认领的键。
 */

const EXPECTED_PORT_IDS: readonly AppPortId[] = [
	"modelTransport",
	"executionBackend",
	"toolSource",
	"promptSlot",
	"middleware",
	"transcriptStore",
	"eventSink",
	"clockId",
];

/**
 * ServiceMap 是纯类型接口，运行时不可枚举：这里维护显式镜像。
 * 新增/删除 ServiceMap 键时必须同步更新本表（否则下面的断言会失败）。
 */
const SERVICE_MAP_KEYS = ["transport", "execBackend", "tools", "promptComposer", "compactor"] as const;

const engineSrcDir = dirname(fileURLToPath(import.meta.url));

function listSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listSourceFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
	}
	return out;
}

function extractListedKeys(source: string, callPattern: RegExp): string[] {
	const keys: string[] = [];
	for (const match of source.matchAll(callPattern)) {
		const body = match[1] ?? "";
		for (const literal of body.matchAll(/["']([A-Za-z0-9_]+)["']/g)) {
			keys.push(literal[1]!);
		}
	}
	return keys;
}

describe("engine port guard (eight ports, closed set)", () => {
	it("declares exactly the eight known ports, each once", () => {
		expect(APP_PORTS).toHaveLength(8);
		expect(APP_PORTS.map((port) => port.id)).toEqual([...EXPECTED_PORT_IDS]);
		expect(new Set(APP_PORTS.map((port) => port.id)).size).toBe(8);
	});

	it("keeps every port descriptor complete", () => {
		for (const port of APP_PORTS) {
			expect(port.docName.trim().length).toBeGreaterThan(0);
			expect(port.contracts.length).toBeGreaterThan(0);
			expect(["service", "constructor", "event"]).toContain(port.channel);
			expect(port.implementedIn.length).toBeGreaterThan(0);
			if (port.channel === "service") expect(port.serviceKeys.length).toBeGreaterThan(0);
			for (const key of port.serviceKeys) expect(SERVICE_MAP_KEYS).toContain(key);
		}
	});

	it("claims every ServiceMap key by a port or an explicit internal-service record", () => {
		const claimed = claimedServiceKeys();
		const internal = INTERNAL_SERVICES.map((service) => service.key);
		const allCovered = [...new Set([...claimed, ...internal])].sort();
		expect(allCovered).toEqual([...SERVICE_MAP_KEYS].sort());

		for (const service of INTERNAL_SERVICES) {
			expect(service.why.trim().length).toBeGreaterThan(0);
			expect(claimed).not.toContain(service.key);
		}
	});

	it("only references claimed service keys in plugin requires / inject lists", () => {
		const allowed = new Set<string>([...claimedServiceKeys(), ...INTERNAL_SERVICES.map((service) => service.key)]);
		const files = listSourceFiles(engineSrcDir);
		expect(files.length).toBeGreaterThan(0);
		const violations: string[] = [];
		for (const file of files) {
			const source = readFileSync(file, "utf8");
			const required = extractListedKeys(source, /requires\s*:\s*\[([^\]]*)\]/g);
			const injected = extractListedKeys(source, /\binject\s*\(\s*\[([^\]]*)\]/g);
			for (const key of [...required, ...injected]) {
				if (!allowed.has(key)) violations.push(`${file.replace(resolve(engineSrcDir, "..", "..", ".."), "")}: ${key}`);
			}
		}
		expect(violations).toEqual([]);
	});
});
