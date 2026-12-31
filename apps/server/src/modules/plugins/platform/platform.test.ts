import { openMemoryDatabase } from "../../../infra/db/database.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { JobService } from "./jobs.js";
import { SecretsService } from "./secrets.js";
import { DocumentDataService } from "./data.js";
import { CapabilityRegistry, validateAgainstSchema } from "./capabilities.js";
import { OutboxService } from "./outbox.js";
import { PolicyAuditService } from "./policy.js";
import { TelemetryService } from "./telemetry.js";
import { assessPluginTrust, checkDeclaredNodeImports, computePermissionDiff } from "./trust.js";
import { EventBus } from "../../../infra/events.js";
import type { AppDatabase } from "../../../infra/db/database.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function makeDb(): AppDatabase {
	const db = openMemoryDatabase();
	cleanups.push(() => db.close());
	return db;
}

describe("Omni Platform 2.0: JobService", () => {
	it("supports delay job, retry backoff, timeout, overlap skip and run history", async () => {
		const jobs = new JobService(makeDb());
		cleanups.push(() => jobs.disposeAll());
		let attempts = 0;
		jobs.schedule("p1", { name: "flaky", delayMs: 20, timeoutMs: 200, retry: { maxAttempts: 3, backoffMs: 10, factor: 2 } }, () => {
			attempts++;
			if (attempts < 2) throw new Error("boom");
			return { ok: true };
		});
		const triggered = await jobs.trigger("p1", "flaky");
		expect(triggered.status).toBe("ok");
		expect(attempts).toBeGreaterThanOrEqual(2);
		const list = await jobs.list("p1");
		expect(list[0]?.name).toBe("flaky");
		const hist = await jobs.history("p1", "flaky");
		expect(hist.some((r) => r.status === "error")).toBe(true);
		expect(hist.some((r) => r.status === "ok")).toBe(true);

		// timeout job
		jobs.schedule("p1", { name: "slow", delayMs: 99999, timeoutMs: 20, retry: { maxAttempts: 1 } }, async (_ctx) => new Promise(() => {}));
		const timed = await jobs.trigger("p1", "slow");
		expect(timed.status).toBe("timeout");
	});

	it("enforces overlap=skip on concurrent manual triggers", async () => {
		const jobs = new JobService(makeDb());
		cleanups.push(() => jobs.disposeAll());
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		jobs.schedule("p1", { name: "serial", intervalMs: 60000, overlap: "skip", retry: { maxAttempts: 1 } }, async () => { await gate; return "done"; });
		const p1 = jobs.trigger("p1", "serial");
		await new Promise((r) => setTimeout(r, 5));
		const p2 = await jobs.trigger("p1", "serial");
		expect(p2.status).toBe("skipped");
		release();
		const r1 = await p1;
		expect(r1.status).toBe("ok");
	});
});

describe("Omni Platform 2.0: SecretsService", () => {
	it("encrypts secrets at rest and isolates handles per plugin", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-secrets-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const db = makeDb();
		const sec = new SecretsService(db, dir);
		await sec.set("alice", "api-token", "sk-super-secret-123456789");
		await sec.set("bob", "header:x-key", "custom-value");
		const row = db.prepare("SELECT ciphertext FROM omni_secrets WHERE plugin_id='alice'").get() as { ciphertext: string };
		expect(row.ciphertext).not.toContain("sk-super-secret");
		expect(await sec.get("alice", "api-token")).toBe("sk-super-secret-123456789");
		const h = await sec.handle("alice", "api-token");
		expect(await sec.resolve("alice", h.ref)).toBe("sk-super-secret-123456789");
		expect(await sec.resolve("bob", h.ref)).toBeUndefined();
	});
});

describe("Omni Platform 2.0: DocumentDataService", () => {
	it("queries with conditions, paginates and runs version migrations", async () => {
		const data = new DocumentDataService(makeDb());
		data.put("p", "notes", { title: "Alpha", priority: 3, tags: ["work"] });
		data.put("p", "notes", { title: "Beta", priority: 1, tags: ["home"] });
		data.put("p", "notes", { title: "Gamma", priority: 5 });
		expect(data.count("p", "notes")).toBe(3);
		expect(data.query("p", "notes", { where: [{ field: "priority", op: "gte", value: 3 }], orderBy: "priority", order: "asc" }).map((d: any) => d.title)).toEqual(["Alpha", "Gamma"]);
		expect(data.query("p", "notes", { where: { title: "Beta" } })).toHaveLength(1);
		let migratedFrom = -1;
		await data.migrate("p", 2, (from) => { migratedFrom = from; });
		expect(migratedFrom).toBe(0);
		expect(data.export("p").notes).toHaveLength(3);
	});
});

describe("Omni Platform 2.0: CapabilityRegistry", () => {
	it("routes by priority, skips unhealthy provider and validates schema", async () => {
		const caps = new CapabilityRegistry();
		caps.provide("p-bad", { capability: "vector-store", version: "1.0.0", priority: 10, health: () => false, impl: { search: () => "bad" } });
		caps.provide("p-ok", { capability: "vector-store", version: "1.0.0", priority: 20, schema: { search: { params: { type: "array", items: { type: "string" } }, result: { type: "object" } } }, impl: { search: (q: string) => ({ hit: q }) } });
		expect(await caps.invoke("vector-store", "search", "hello")).toEqual({ hit: "hello" });
		await expect(caps.invoke("vector-store", "search", 123 as any)).rejects.toThrow(/Schema validation/);
		expect(() => validateAgainstSchema({ a: 1 }, { type: "object", required: ["b"] })).toThrow();
	});
});

describe("Omni Platform 2.0: OutboxService", () => {
	it("persists offsets, retries failures and writes dead letters after maxAttempts", async () => {
		const db = makeDb();
		const outbox = new OutboxService(db);
		cleanups.push(() => outbox.disposeAll());
		const got: string[] = [];
		outbox.publish("orders", { n: 1 });
		outbox.publish("orders", { n: 2 });
		outbox.subscribe("p", "orders", (ev) => {
			const n = (ev.payload as { n: number }).n;
			if (n === 1 && ev.offset === 1) { outbox.publish("noop", null); }
			got.push(`${ev.payload && (ev.payload as any).n}`);
		}, { maxAttempts: 1 });
		// Failing subscriber
		outbox.subscribe("p2", "orders", () => { throw new Error("consumer down"); }, { maxAttempts: 2, retryMs: 5 });
		await new Promise((r) => setTimeout(r, 150));
		expect(got).toContain("1");
		expect(got).toContain("2");
		expect(outbox.deadLetters("p2").length).toBe(2);
	});
});

describe("Omni Platform 2.0: PolicyAuditService & Telemetry", () => {
	it("evaluates glob/arg rules and redacts secrets in audit logs", async () => {
		const pol = new PolicyAuditService({ db: makeDb(), eventBus: new EventBus() });
		pol.addRule("guard", { effect: "deny", tools: ["bash"], argsMatch: { command: "rm -rf*" }, priority: 1, reason: "no recursive delete" });
		pol.addRule("guard", { effect: "ask", tools: ["plugin__*__*"], priority: 50 });
		expect(pol.check("guard", { toolName: "bash", args: { command: "rm -rf /" } }).decision).toBe("deny");
		expect(pol.check("guard", { toolName: "bash", args: { command: "ls" } }).decision).toBe("allow");
		expect(pol.check("guard", { toolName: "plugin__x__y", args: {} }).decision).toBe("ask");
		await pol.audit("guard", "test", "token sk-1234567890abcdef123456 leaked");
		const rows = pol.queryAudit("guard");
		expect(rows[0]?.summary).not.toContain("sk-1234567890abcdef123456");
	});

	it("records telemetry metrics and health checks", async () => {
		const t = new TelemetryService();
		t.record("p", "hook:model:request", 25, true);
		t.record("p", "hook:model:request", 50, false, { error: new Error("fail") });
		t.observe("p", "custom.latency", 10);
		t.health("p", "ok-check", () => true);
		expect(await t.runHealth("p")).toEqual([{ name: "ok-check", ok: true }]);
		const snap = await t.globalSnapshot();
		expect(snap.plugins.p?.runtime["hook:model:request"]?.calls).toBe(2);
		expect(snap.plugins.p?.runtime["hook:model:request"]?.errors).toBe(1);
	});
});

describe("Omni Platform 2.0: Supply-chain trust & nodeModules guard", () => {
	it("verifies Ed25519 signed package and rejects tampering", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-trust-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const manifest = { id: "signed-demo", name: "Demo", version: "1.0.0", permissions: ["tools"] };
		await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
		await writeFile(join(dir, "server.mjs"), "export default { activate() {} };");
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const { computePluginHashes } = await import("./trust.js");
		const files = computePluginHashes(dir);
		const pubDer = publicKey.export({ type: "spki", format: "der" });
		const sig = cryptoSign(null, Buffer.from(JSON.stringify(files)), privateKey).toString("base64");
		await writeFile(join(dir, "PLUGIN_SIG.json"), JSON.stringify({ algorithm: "ed25519", publicKey: pubDer.toString("base64"), signature: sig, files }));
		expect(assessPluginTrust(dir, manifest as any).level).toBe("verified");
		await writeFile(join(dir, "server.mjs"), "export default { activate() { /* tampered */ } };");
		expect(assessPluginTrust(dir, manifest as any).level).toBe("unverified");
	});

	it("blocks undeclared fs/child_process imports and computes permission diff", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-imports-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		await writeFile(join(dir, "server.mjs"), "import { readFile } from 'node:fs/promises'; import cp from 'node:child_process'; export default {};");
		expect(() => checkDeclaredNodeImports(dir, { permissions: [], nodeModules: ["node:fs/promises"] } as any)).toThrow(/child_process/);
		expect(() => checkDeclaredNodeImports(dir, { permissions: [], nodeModules: ["node:fs/promises", "node:child_process"] } as any)).not.toThrow();
		const diff = computePermissionDiff({ permissions: ["tools"] } as any, { permissions: ["tools", "secrets"], nodeModules: ["node:fs"] } as any);
		expect(diff).toEqual(["permission:secrets", "nodeModule:node:fs"]);
	});
});
