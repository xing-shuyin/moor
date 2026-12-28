import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonFile } from "./json-file.js";
import { MAX_NAMESPACE_KEYS, MAX_VALUE_BYTES, PluginStorage } from "./storage.js";
import { createPluginHostFacade } from "./host-facade.js";
import type { PluginInstance } from "./instance.js";

const cleanups: string[] = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "moor-plugin-storage-"));
	cleanups.push(dir);
	return dir;
}

describe("JsonFile & PluginStorage", () => {
	it("preserves keys across concurrent set/update calls (even across JsonFile instances)", async () => {
		const dir = await tempDir();
		const storage = new PluginStorage(dir, (p, fb) => new JsonFile(p, fb));
		await Promise.all(Array.from({ length: 50 }, (_, i) => storage.set("demo", `k${i}`, { i })));
		const filePath = join(dir, "demo", "store.json");
		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				new JsonFile<Record<string, number>>(filePath, {}).update((prev) => ({ ...prev, [`extra${i}`]: i })),
			),
		);
		const file = new JsonFile<Record<string, unknown>>(filePath, {});
		const all = await file.read();
		expect(Object.keys(all)).toHaveLength(70);
		expect(all.k49).toEqual({ i: 49 });
	});

	it("rejects invalid keys, oversized values, non-serializable values and key count overflow", async () => {
		const dir = await tempDir();
		const storage = new PluginStorage(dir, (p, fb) => new JsonFile(p, fb));
		await expect(storage.set("demo", "../evil", 1)).rejects.toThrow(/Invalid storage key/);
		await expect(storage.set("demo", "fn", () => {})).rejects.toThrow(/JSON-serializable/);
		await expect(storage.set("demo", "undef", undefined)).rejects.toThrow(/JSON-serializable/);
		await expect(storage.set("demo", "big", "x".repeat(MAX_VALUE_BYTES))).rejects.toThrow(/size limit/);

		// Seed MAX_NAMESPACE_KEYS keys via JsonFile then verify storage.set refuses new keys.
		await new JsonFile<Record<string, unknown>>(join(dir, "demo", "store.json"), {}).write(
			Object.fromEntries(Array.from({ length: MAX_NAMESPACE_KEYS }, (_, i) => [`key${i}`, i])),
		);
		await expect(storage.set("demo", "overflow", 1)).rejects.toThrow(/key limit exceeded/);
		// Updating an existing key is still allowed.
		await storage.set("demo", "key0", 42);
		expect(await storage.get("demo", "key0")).toBe(42);
	});

	it("rejects storage access on host facade once instance is closed", async () => {
		const dir = await tempDir();
		const storage = new PluginStorage(dir, (p, fb) => new JsonFile(p, fb));
		const instance = {
			epoch: 1,
			closed: false,
			closedSignal: new AbortController().signal,
			effect: () => () => {},
		} as unknown as PluginInstance;
		const manifest = {
			id: "demo",
			version: "1.0.0",
			permissions: ["storage"],
		} as never;
		const facade = createPluginHostFacade(manifest, instance, {
			storage,
			publishPluginEvent: () => {},
		} as never);
		await facade.storage!.set("a", 1);
		expect(await facade.storage!.get("a")).toBe(1);
		(instance as { closed: boolean }).closed = true;
		await expect(facade.storage!.set("b", 2)).rejects.toThrow(/disposed/);
		await expect(facade.storage!.get("a")).rejects.toThrow(/disposed/);
		await expect(facade.storage!.delete("a")).rejects.toThrow(/disposed/);
	});
});
