import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../../apps/server/src/start-app.js";
import { createTestEnv } from "../../apps/server/testkit/harness.js";
import { startFakeGateway } from "../../apps/server/testkit/fake-gateway.js";

describe("测试宿主与组合根生命周期加固验证", () => {
	it("同一对话连续两轮 runTurn：第二轮只返回本轮新增的增量转录，不会把第一轮旧回复当成结果", async () => {
		const env = await createTestEnv({
			scripts: [
				{ reply: { type: "text", text: "第一轮独有标记" } },
				{ reply: { type: "text", text: "第二轮独有标记" } },
			],
		});
		const conv = await env.createConversation();
		const r1 = await env.runTurn(conv.id, "第一轮");
		const r2 = await env.runTurn(conv.id, "第二轮");

		const t1 = r1.flatMap((e) => (Array.isArray(e.message?.content) ? e.message!.content!.map((b) => b.text ?? "") : []));
		const t2 = r2.flatMap((e) => (Array.isArray(e.message?.content) ? e.message!.content!.map((b) => b.text ?? "") : []));
		expect(t1).toContain("第一轮独有标记");
		expect(t1).not.toContain("第二轮独有标记");
		expect(t2).toContain("第二轮独有标记");
		expect(t2).not.toContain("第一轮独有标记");
	});

	it("假网关还有未释放的挂起门时，close() 在 2 秒内正常返回不死锁", async () => {
		const fake = await startFakeGateway();
		const { gate } = fake.holdNext();
		fake.enqueue({ type: "text", text: "hung" }, { before: gate });
		// 发一个永不主动 release 的请求把服务端挂住
		void fetch(`${fake.baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: "hi" }] }),
		}).catch(() => {});
		await new Promise((r) => setTimeout(r, 100));

		const started = Date.now();
		await fake.close();
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("端口被占用导致 startApp 监听失败时：已获取的实例锁与数据库句柄被回收，不阻塞下一次正常启动", async () => {
		const blocker = createServer();
		await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
		const busyPort = (blocker.address() as { port: number }).port;

		const root = await mkdtemp(join(tmpdir(), "app-listen-fail-"));
		const dataDir = join(root, "data");
		await mkdir(dataDir, { recursive: true });
		try {
			await expect(startApp({
				port: busyPort,
				host: "127.0.0.1",
				dataDir,
				autostartExternal: false,
				acquireLock: true, // 开启真实文件锁，验证失败回滚会释放它
			})).rejects.toThrow();

			// 同 dataDir 立刻重新 startApp（随机端口）：若上次失败漏放锁或漏关 DB，这里会因锁占用失败
			const handle = await startApp({ port: 0, host: "127.0.0.1", dataDir, autostartExternal: false, acquireLock: true });
			expect(handle.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			await handle.close();
		} finally {
			await new Promise<void>((r) => blocker.close(() => r()));
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
