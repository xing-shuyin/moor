/**
 * Real-browser scroll stability E2E (Chrome headless + CDP, no extra npm dependencies).
 *
 * Seeds a temporary SQLite data dir with a long multi-turn conversation, starts the real server,
 * opens the real built web app in headless Chrome and verifies viewport anchors across:
 *  1. loading an older page above the current reading position (including async height growth above it);
 *  2. growth below the anchor while reading history (streaming / turn end must not pull the viewport);
 *  3. following mode at the bottom (streaming output stays pinned to the bottom).
 *
 * Run with: npm run test:scroll
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { openAppDatabase } from "../apps/server/src/infra/db/index.js";
import { ConversationsService } from "../apps/server/src/modules/conversations/service.js";
import type { WorkspaceService } from "../apps/server/src/modules/workspaces/index.js";

const repoRoot = resolve(import.meta.dirname, "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

function near(actual: number, expected: number, tolerance = 2): boolean {
	return Math.abs(actual - expected) <= tolerance;
}

async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolvePort(port));
		});
		srv.on("error", reject);
	});
}

function chromePath(): string {
	const candidates =
		process.platform === "win32"
			? [
					"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
					"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
				]
			: process.platform === "darwin"
				? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
				: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	throw new Error(`Chrome/Edge not found (looked at: ${candidates.join(", ")})`);
}

class CdpClient {
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	readonly events: Array<{ method: string; params?: any }> = [];

	private constructor(private readonly ws: WebSocket) {
		ws.addEventListener("message", (event) => {
			const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: unknown };
			if (typeof msg.id !== "number") {
				if (msg.method) this.events.push({ method: msg.method, params: msg.params });
				return;
			}
			const waiter = this.pending.get(msg.id);
			if (!waiter) return;
			this.pending.delete(msg.id);
			if (msg.error) waiter.reject(new Error(msg.error.message ?? "CDP error"));
			else waiter.resolve(msg.result);
		});
		ws.addEventListener("close", () => {
			for (const waiter of this.pending.values()) waiter.reject(new Error("CDP socket closed"));
			this.pending.clear();
		});
	}

	static async connect(url: string): Promise<CdpClient> {
		const ws = new WebSocket(url);
		await new Promise<void>((resolveOpen, reject) => {
			ws.addEventListener("open", () => resolveOpen(), { once: true });
			ws.addEventListener("error", () => reject(new Error(`Failed to connect to ${url}`)), { once: true });
		});
		return new CdpClient(ws);
	}

	send(method: string, params: Record<string, unknown> = {}): Promise<any> {
		const id = this.nextId++;
		return new Promise((resolveCall, rejectCall) => {
			this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	async evaluate<T>(expression: string): Promise<T> {
		const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
		if (result?.exceptionDetails) {
			throw new Error(`Page evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
		}
		return result?.result?.value as T;
	}

	async waitFor<T>(expression: string, timeoutMs = 10_000, label = expression): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		let lastError: unknown;
		while (Date.now() < deadline) {
			try {
				const value = await this.evaluate<T>(expression);
				if (value) return value;
			} catch (error) {
				lastError = error;
			}
			await sleep(80);
		}
		throw new Error(`Timed out waiting for ${label}: ${lastError instanceof Error ? lastError.message : ""}`);
	}

	close(): void {
		try {
			this.ws.close();
		} catch {}
	}
}

async function seedConversation(dataDir: string): Promise<{ conversationId: string }> {
	const { db } = openAppDatabase(dataDir);
	const workspaces = {
		getRecord: async () => ({ id: "ws_roll", name: "roll", kind: "local", path: repoRoot, createdAt: 1 }),
	} as unknown as WorkspaceService;
	const conversations = new ConversationsService(db, workspaces);
	const conv = await conversations.create({ title: "滚动稳定性测试", workspaceId: "ws_roll", model: null });
	const transcript = await conversations.transcripts.open(conv.id, { owner: "e2e-seed" });
	// 240 entries = 40 turns of 6 entries: user, assistant step1 (thinking+tool_call), tool_result1,
	// assistant step2 (thinking+tool_call), tool_result2, assistant final text. The initial tail page is
	// seq 161..240, so it starts with a tool_result whose tool_call is in the earlier page (seq 81..160).
	// This reproduces the real page-boundary split that used to render a temporary orphan row and then
	// vanish when the earlier page was prepended, destroying the scroll anchor at the top of the page.
	let seq = 0;
	for (let turn = 0; turn < 40; turn++) {
		const u = seq++;
		await transcript.appendMessage({
			role: "user",
			content: `用户消息 ${turn}：请检查第 ${turn} 段内容的滚动位置。`,
			timestamp: 1000 + u,
		} as any);
		for (const step of [1, 2]) {
			const a = seq++;
			const callId = `call_${turn}_${step}`;
			await transcript.appendMessage({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `步骤 ${turn}-${step} 的思考过程。`.repeat(4 + (a % 5)) },
					{ type: "tool_call", callId, name: step === 1 ? "read" : "bash", args: { path: `src/file_${a}.ts`, command: "echo ok" } },
				],
				stopReason: "tool_use",
				timestamp: 1000 + a,
			} as any);
			const r = seq++;
			await transcript.appendMessage({
				role: "tool_result",
				callId,
				toolName: step === 1 ? "read" : "bash",
				content: [{ type: "text", text: `工具结果 ${turn}-${step}：`.repeat(3) }],
				isError: false,
				timestamp: 1000 + r,
			} as any);
		}
		const f = seq++;
		const text = [
			`助手回复 ${turn}（最终）：这里是第 ${turn} 段回复。`,
			"",
			turn % 5 === 0
				? ["```ts", `const step_${turn} = ${turn};`, "console.log(step);", "```"].join("\n")
				: Array.from({ length: 2 + (turn % 4) }, (_, k) => `- 要点 ${turn}-${k}：保持当前阅读位置不跳动。`).join("\n"),
			"",
			turn % 7 === 0 ? "这是一段更长的段落，用来制造不同高度的消息，确保滚动锚点测试跨越多个真实消息节点。" : "",
		].join("\n");
		await transcript.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
			timestamp: 1000 + f,
		} as any);
	}
	transcript.release();
	db.close();
	return { conversationId: conv.id };
}

async function main(): Promise<void> {
	const tempRoot = await mkdtemp(join(tmpdir(), "app-scroll-e2e-"));
	const dataDir = join(tempRoot, "data");
	await mkdir(dataDir, { recursive: true });
	const profileDir = join(tempRoot, "chrome-profile");
	await mkdir(profileDir, { recursive: true });

	let server: ChildProcess | null = null;
	let chrome: ChildProcess | null = null;
	let cdp: CdpClient | null = null;

	try {
		const { conversationId } = await seedConversation(dataDir);
		const port = await freePort();
		const cdpPort = await freePort();
		const baseUrl = `http://127.0.0.1:${port}`;

		server = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				join(repoRoot, "apps/server/src/main.ts"),
				"--port",
				String(port),
				"--host",
				"127.0.0.1",
				"--data-dir",
				dataDir,
				"--web-dist",
				join(repoRoot, "apps/web/dist"),
			],
			{ cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: `${process.env.PATH ?? ""}${delimiter}` } },
		);
		let serverLog = "";
		server.stdout?.on("data", (d) => (serverLog += String(d)));
		server.stderr?.on("data", (d) => (serverLog += String(d)));

		const healthDeadline = Date.now() + 15_000;
		let healthy = false;
		while (Date.now() < healthDeadline) {
			try {
				const res = await fetch(`${baseUrl}/api/health`);
				if (res.ok) {
					healthy = true;
					break;
				}
			} catch {}
			await sleep(120);
		}
		assert(healthy, `test server failed to start on ${baseUrl}\n${serverLog}`);

		const executable = chromePath();
		chrome = spawn(
			executable,
			[
				"--headless=new",
				"--disable-gpu",
				"--no-sandbox",
				"--disable-extensions",
				"--no-first-run",
				"--no-default-browser-check",
				"--hide-scrollbars",
				`--remote-debugging-port=${cdpPort}`,
				`--user-data-dir=${profileDir}`,
				"--window-size=1200,800",
				"about:blank",
			],
			{ stdio: "ignore" },
		);

		const versionDeadline = Date.now() + 15_000;
		let browserWs = "";
		while (Date.now() < versionDeadline) {
			try {
				const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
				if (res.ok) {
					const info = (await res.json()) as { webSocketDebuggerUrl?: string };
					if (info.webSocketDebuggerUrl) {
						browserWs = info.webSocketDebuggerUrl;
						break;
					}
				}
			} catch {}
			await sleep(120);
		}
		assert(browserWs, "Chrome headless did not expose CDP");
		// Create a fresh page target via the browser endpoint.
		const newTarget = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" });
		const target = (await newTarget.json()) as { webSocketDebuggerUrl: string };
		cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
		await cdp.send("Page.enable");
		await cdp.send("Runtime.enable");
		await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });

		// First load establishes the origin, then preselect the seeded conversation and reload.
		await cdp.send("Page.navigate", { url: baseUrl });
		await cdp.waitFor(`document.readyState === "complete"`, 10_000, "initial page load");
		await cdp.evaluate(`localStorage.setItem("app.conversation", ${JSON.stringify(conversationId)}); localStorage.setItem("app.leftWidth", "0"); true`);
		await cdp.send("Page.reload", { ignoreCache: true });
		await cdp.waitFor(`document.readyState === "complete"`, 10_000, "reload complete");
		await sleep(1500);
		if (process.env.SCROLL_E2E_DEBUG) {
			console.log(
				"EVENTS:",
				JSON.stringify(
					cdp.events
						.filter((e) => /exception|console|log/i.test(e.method))
						.map((e) => ({ method: e.method, text: e.params?.entry?.text ?? e.params?.args?.map((a: any) => a.value ?? a.description).join(" "), exc: e.params?.exceptionDetails?.exception?.description }))
						.slice(-10),
				),
			);
			console.log(
				"DEBUG:",
				await cdp.evaluate(
					`JSON.stringify({ ready: document.readyState, root: document.getElementById("root")?.innerHTML?.slice(0, 200), scripts: [...document.scripts].map((s) => s.src), res: performance.getEntriesByType("resource").map((r) => r.name).slice(-10), local: localStorage.getItem("app.conversation"), chat: Boolean(document.querySelector(".chat-scroll")), msgs: document.querySelectorAll(".chat-inner > .msg").length, earlier: Boolean(document.querySelector(".chat-load-earlier")), text: document.body.innerText.slice(0, 300) })`,
				),
			);
			for (const path of ["/api/health", "/api/conversations", "/api/workspaces", "/api/settings"]) {
				try {
					const res = await fetch(`${baseUrl}${path}`);
					console.log("API", path, res.status, (await res.text()).slice(0, 200));
				} catch (error) {
					console.log("API", path, "ERR", error);
				}
			}
		}
		await cdp.waitFor(
			`(() => { const s = document.querySelector(".chat-scroll"); const msgs = document.querySelectorAll(".chat-inner > .msg"); return Boolean(s && msgs.length >= 20 && s.scrollHeight > s.clientHeight * 2 && document.querySelector(".chat-load-earlier")); })()`,
			15_000,
			"conversation initial page rendered",
		);
		// Let sticky-bottom settle at the end.
		await sleep(600);
		const initial = await cdp.evaluate<{ scrollTop: number; scrollHeight: number; clientHeight: number; msgs: number }>(
			`(() => { const s = document.querySelector(".chat-scroll"); return { scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, clientHeight: s.clientHeight, msgs: document.querySelectorAll(".chat-inner > .msg").length }; })()`,
		);
		assert(initial.msgs >= 20 && initial.msgs <= 90, `initial page should mount one 80-entry page (grouped turns), got ${initial.msgs}`);
		assert(initial.scrollHeight - initial.scrollTop - initial.clientHeight <= 3, "initial load should land at the bottom");

		// ---- Scenario 1: loading older messages upward keeps the currently read message still ----
		await cdp.evaluate(`(() => { const s = document.querySelector(".chat-scroll"); s.scrollTop = 0; s.dispatchEvent(new Event("scroll")); return true; })()`);
		await sleep(250);
		const beforeLoad = await cdp.evaluate<{ top: number; scrollTop: number; scrollHeight: number; msgs: number; anchorText: string; anchorId: string; anchorClass: string }>(
			`(() => {
				const s = document.querySelector(".chat-scroll");
				const msgs = [...document.querySelectorAll(".chat-inner > .msg")];
				const viewport = s.getBoundingClientRect();
				const msg = msgs.find((m) => m.getBoundingClientRect().bottom > viewport.top + 1);
				let anchor = msg;
				const body = msg.querySelector(":scope > .msg-assistant-body, :scope > .msg-user-body");
				if (body) {
					const block = [...body.children].find((el) => el.getBoundingClientRect().bottom > viewport.top + 1);
					if (block) anchor = block;
				}
				window.__scrollAnchor = anchor;
				window.__scrollAnchorMsg = msg;
				const r = anchor.getBoundingClientRect();
				return { top: r.top, scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, msgs: msgs.length, anchorText: (anchor.textContent || "").slice(0, 24), anchorId: msg.dataset.entryId || "", anchorClass: anchor.className };
			})()`,
		);
		await cdp.evaluate(`document.querySelector(".chat-load-earlier").click(); true`);
		await cdp.waitFor(
			`(() => { const b = document.querySelector(".chat-load-earlier"); return document.querySelectorAll(".chat-inner > .msg").length > ${beforeLoad.msgs} && (!b || !b.disabled); })()`,
			10_000,
			"older page loaded",
		);
		await sleep(700); // allow async images / rich blocks / layout to settle
		const afterLoad = await cdp.evaluate<{ top: number; scrollTop: number; scrollHeight: number; msgs: number; connected: boolean; anchorText: string }>(
			`(() => {
				const s = document.querySelector(".chat-scroll");
				const a = window.__scrollAnchor;
				const r = a.getBoundingClientRect();
				return { top: r.top, scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, msgs: document.querySelectorAll(".chat-inner > .msg").length, connected: a.isConnected, anchorText: (a.textContent || "").slice(0, 24) };
			})()`,
		);
		assert(afterLoad.msgs > beforeLoad.msgs, "clicking load-earlier should mount an earlier page");
		const sameKeyExists = await cdp.evaluate<boolean>(
			`(() => { const id = ${JSON.stringify(beforeLoad.anchorId)}; if (!id) return false; return Boolean(document.querySelector('.chat-inner > .msg[data-entry-id="' + id + '"]')); })()`,
		);
		assert(
			afterLoad.connected && sameKeyExists,
			`inner anchor DOM block should survive prepending (before block=${beforeLoad.anchorClass} id=${beforeLoad.anchorId} top=${beforeLoad.top}; after connected=${afterLoad.connected} sameKeyExists=${sameKeyExists} afterTop=${afterLoad.top})`,
		);
		assert(near(afterLoad.top, beforeLoad.top, 2), `anchor jumped after loading older page: before=${beforeLoad.top}, after=${afterLoad.top}`);
		assert(afterLoad.scrollTop > beforeLoad.scrollTop + 100, `scrollTop should compensate for prepended history (before=${beforeLoad.scrollTop}, after=${afterLoad.scrollTop})`);
		assert(afterLoad.scrollHeight > beforeLoad.scrollHeight + 100, "loading earlier should increase history height");

		// Simulate late async growth above the anchor (lazy image decode / mermaid render / code highlight).
		await cdp.evaluate(
			`(() => { const first = document.querySelector(".chat-inner > .msg"); const d = document.createElement("div"); d.id = "e2e-async-grow"; d.style.height = "320px"; first.appendChild(d); return true; })()`,
		);
		await sleep(250);
		const afterAsyncGrowth = await cdp.evaluate<{ top: number; scrollTop: number }>(
			`(() => { const s = document.querySelector(".chat-scroll"); return { top: window.__scrollAnchor.getBoundingClientRect().top, scrollTop: s.scrollTop }; })()`,
		);
		assert(near(afterAsyncGrowth.top, afterLoad.top, 2), `anchor jumped after async height growth above it: before=${afterLoad.top}, after=${afterAsyncGrowth.top}`);
		assert(afterAsyncGrowth.scrollTop > afterLoad.scrollTop + 200, "scrollTop should compensate for async height growth above the anchor");
		await cdp.evaluate(`document.getElementById("e2e-async-grow")?.remove(); true`);
		await sleep(250);

		// ---- Scenario 2: reading history while the conversation grows below (streaming / turn end) ----
		const beforeBottomGrowth = await cdp.evaluate<{ top: number; scrollTop: number }>(
			`(() => { const s = document.querySelector(".chat-scroll"); return { top: window.__scrollAnchor.getBoundingClientRect().top, scrollTop: s.scrollTop }; })()`,
		);
		await cdp.evaluate(
			`(() => { const inner = document.querySelector(".chat-inner"); const d = document.createElement("div"); d.id = "e2e-bottom-grow"; d.style.height = "600px"; inner.appendChild(d); return true; })()`,
		);
		await sleep(300);
		const afterBottomGrowth = await cdp.evaluate<{ top: number; scrollTop: number; distance: number }>(
			`(() => { const s = document.querySelector(".chat-scroll"); return { top: window.__scrollAnchor.getBoundingClientRect().top, scrollTop: s.scrollTop, distance: s.scrollHeight - s.scrollTop - s.clientHeight }; })()`,
		);
		assert(near(afterBottomGrowth.top, beforeBottomGrowth.top, 2), "viewport reading history should not move when content grows below");
		assert(near(afterBottomGrowth.scrollTop, beforeBottomGrowth.scrollTop, 2), "scrollTop should stay unchanged when only bottom content grows while reading history");
		assert(afterBottomGrowth.distance > 100, "test should still be away from the bottom while reading history");
		await cdp.evaluate(`document.getElementById("e2e-bottom-grow")?.remove(); true`);
		await sleep(200);

		// ---- Scenario 3: following bottom pins during downward streaming and at turn end ----
		await cdp.evaluate(
			`(() => { const s = document.querySelector(".chat-scroll"); s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event("scroll")); return true; })()`,
		);
		await sleep(250);
		await cdp.evaluate(
			`(() => { const inner = document.querySelector(".chat-inner"); const d = document.createElement("div"); d.id = "e2e-stream"; d.style.height = "0px"; inner.appendChild(d); window.__stream = d; return true; })()`,
		);
		for (let step = 1; step <= 6; step++) {
			await cdp.evaluate(`(() => { window.__stream.style.height = "${step * 90}px"; return true; })()`);
			await sleep(100);
			const distance = await cdp.evaluate<number>(
				`(() => { const s = document.querySelector(".chat-scroll"); return s.scrollHeight - s.scrollTop - s.clientHeight; })()`,
			);
			assert(distance <= 3, `following bottom should stay pinned during downward growth (step ${step}, distance=${distance})`);
		}
		// Turn end: after streaming stops and final layout settles, still pinned at the bottom.
		await sleep(250);
		const finalDistance = await cdp.evaluate<number>(
			`(() => { const s = document.querySelector(".chat-scroll"); return s.scrollHeight - s.scrollTop - s.clientHeight; })()`,
		);
		assert(finalDistance <= 3, `following bottom should stay pinned at turn end (distance=${finalDistance})`);

		// ---- Scenario 4: quiet fold mode upward pagination also preserves the reading anchor ----
		await cdp.evaluate(`localStorage.setItem("app.displayMode", JSON.stringify({ mode: "quiet", quietStyle: "fold" })); true`);
		await cdp.send("Page.reload", { ignoreCache: true });
		await cdp.waitFor(`document.readyState === "complete"`, 10_000, "quiet mode reload complete");
		await cdp.waitFor(
			`(() => { const s = document.querySelector(".chat-scroll"); const msgs = document.querySelectorAll(".chat-inner > .msg"); return Boolean(s && msgs.length >= 5 && s.scrollHeight > s.clientHeight * 2 && document.querySelector(".chat-load-earlier")); })()`,
			15_000,
			"quiet mode conversation rendered",
		);
		await sleep(500);
		await cdp.evaluate(`(() => { const s = document.querySelector(".chat-scroll"); s.scrollTop = 0; s.dispatchEvent(new Event("scroll")); return true; })()`);
		await sleep(250);
		const quietBefore = await cdp.evaluate<{ top: number; scrollTop: number; msgs: number; text: string }>(
			`(() => {
				const s = document.querySelector(".chat-scroll");
				const msgs = [...document.querySelectorAll(".chat-inner > .msg")];
				const viewport = s.getBoundingClientRect();
				const msg = msgs.find((m) => m.getBoundingClientRect().bottom > viewport.top + 1);
				let anchor = msg;
				const body = msg.querySelector(":scope > .msg-assistant-body, :scope > .msg-user-body");
				if (body) {
					const block = [...body.children].find((el) => el.getBoundingClientRect().bottom > viewport.top + 1);
					if (block) anchor = block;
				}
				window.__quietAnchor = anchor;
				return { top: anchor.getBoundingClientRect().top, scrollTop: s.scrollTop, msgs: msgs.length, text: msg.dataset.entryId || "" };
			})()`,
		);
		await cdp.evaluate(`document.querySelector(".chat-load-earlier").click(); true`);
		await cdp.waitFor(
			`(() => { const b = document.querySelector(".chat-load-earlier"); return document.querySelectorAll(".chat-inner > .msg").length > ${quietBefore.msgs} && (!b || !b.disabled); })()`,
			10_000,
			"quiet mode older page loaded",
		);
		await sleep(500);
		const quietAfter = await cdp.evaluate<{ top: number; scrollTop: number; connected: boolean }>(
			`(() => { const s = document.querySelector(".chat-scroll"); const a = window.__quietAnchor; return { top: a.getBoundingClientRect().top, scrollTop: s.scrollTop, connected: a.isConnected }; })()`,
		);
		assert(quietAfter.connected, "quiet mode anchor DOM node should survive prepending");
		assert(near(quietAfter.top, quietBefore.top, 2), `quiet mode anchor jumped after loading older page: before=${quietBefore.top}, after=${quietAfter.top}`);
		assert(quietAfter.scrollTop > quietBefore.scrollTop + 100, "quiet mode scrollTop should compensate for prepended history");

		console.log("PASS: upward pagination keeps anchor stable (including async growth above it)");
		console.log("PASS: reading history stays still when content grows below (streaming / turn end)");
		console.log("PASS: following mode stays pinned to the bottom during downward streaming and at turn end");
		console.log("PASS: quiet fold mode upward pagination keeps the anchor stable too");
	} finally {
		cdp?.close();
		if (chrome && !chrome.killed) {
			try {
				chrome.kill();
			} catch {}
		}
		if (server && !server.killed) {
			try {
				server.kill();
			} catch {}
		}
		await sleep(400);
		await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
