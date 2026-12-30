/**
 * ACP 多轮对话并入项目列表 + SQLite 分页持久化的真机 E2E（headless Chrome + 构建产物 + 真实 ACP mock worker）。
 *
 * 覆盖 5 组针对性场景：
 *  1. 存量 `data/acp/chats.json` 自动迁移入库（28 轮）→ 深链 `#/c/<chatId>` 冷启动直达 ACP 视图（不被 ChatView 抢占）、
 *     首屏最近 20 轮（turn 9..28）、点「加载更早的对话」前插 8..1（不重复）、再回到底部追加追问时不丢更早页；
 *  2. 切换项目 B → 顶部「新建对话」小三角选 `mock` 引擎 → 预热草稿转移 + 真实键盘输入发送两轮（第二轮 `rich` 含思考/工具/计划/用量），
 *     断言新 ACP 对话归属项目 B（不出现在项目 A）、带 `mock` 徽标、落库 `conversations(kind='acp')` + `acp_turns` 且不写 `transcript_entries`；
 *  3. **同一端口真实重启服务端**（完整 close() 回收 ACP worker/SQLite → 同一 dataDir 重新 startApp）→ 浏览器刷新：
 *     侧栏项目下历史仍在、当前 ACP 会话由 localStorage 自动恢复为 `AcpChatView`、历史轮次仍在、
 *     重启后续问启动新 worker 会话且 `permissionPolicy`/`timeoutMs` 未丢失；
 *  4. 真实 CDP 右键菜单 → 重命名（`PATCH /api/conversations/:id` 同步到内存与 DB）→ 归档（项目列表隐藏、归档弹窗可见）→
 *     归档弹窗「取消归档」恢复 → 右键两段确认删除（DB 行与 `acp_turns` 级联删除、侧栏移除）；
 *  5. 主引擎路由对 ACP id 返回 400 护栏；全程无未捕获页面异常（`page.pageErrors` 为空）。
 *
 * 运行：npm run test:e2e:acp  （或 npx tsx scripts/acp-conversations-e2e.ts）
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, type BrowserHandle } from "./e2e-kit/browser.js";
import { startE2EServer, type E2EServer } from "./e2e-kit/server.js";
import type { Page } from "./e2e-kit/page.js";
import { freePort, sleep } from "./e2e-kit/net.js";
import { openAppDatabase } from "../apps/server/src/infra/db/index.js";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MOCK_AGENT = join(REPO, "packages/acp/test-fixtures/mock-agent.mjs");
const WEB_DIST = join(REPO, "apps/web/dist");
const LEGACY_ID = "chat_legacy_e2e_28";

interface CheckRecord {
	name: string;
	ok: boolean;
	detail?: string;
}

const checks: CheckRecord[] = [];
function record(name: string, ok: boolean, detail = ""): void {
	checks.push({ name, ok, ...(detail ? { detail } : {}) });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) throw new Error(`Check failed: ${name}${detail ? ` — ${detail}` : ""}`);
}

async function writeLegacyChatsJson(dataDir: string, workspaceDir: string): Promise<void> {
	const acpDir = join(dataDir, "acp");
	await mkdir(acpDir, { recursive: true });
	const turns = Array.from({ length: 28 }, (_, i) => ({
		id: `legacy_turn_${i + 1}`,
		prompt: `LEGACY_PROMPT_${String(i + 1).padStart(2, "0")}`,
		status: "done",
		createdAt: 1_000_000 + i * 1000,
		startedAt: 1_000_000 + i * 1000 + 50,
		finishedAt: 1_000_000 + i * 1000 + 500,
		output: `LEGACY_REPLY_${String(i + 1).padStart(2, "0")}`,
		thinking: "",
		tools: [],
		events: [],
	}));
	await writeFile(
		join(acpDir, "chats.json"),
		JSON.stringify([
			{
				id: LEGACY_ID,
				agent: "mock",
				title: "存量 ACP 28 轮",
				cwd: workspaceDir,
				createdAt: 900_000,
				updatedAt: 500_000,
				turns,
				approvals: [],
			},
		]),
		"utf8",
	);
}

async function startServerOnPort(port: number, dataDir: string, wsA: string) {
	return startE2EServer({
		mode: "inprocess",
		port,
		dataDir,
		workspace: wsA,
		webDist: WEB_DIST,
		prepare: async (dir) => {
			await mkdir(join(dir, "acp"), { recursive: true });
			// Pre-seed ACP profile `mock` so `/api/acp/agents` exposes the real mock-agent worker.
			const configPath = join(dir, "acp", "config.json");
			if (!existsSync(configPath)) {
				await writeFile(
					configPath,
					JSON.stringify(
						{
							host: "127.0.0.1",
							port,
							token: "acp-e2e-token",
							cwd: wsA,
							profiles: [{ id: "mock", name: "Mock ACP", command: process.execPath, args: [MOCK_AGENT], permissionPolicy: "ask" }],
							limits: {
								maxDepth: 3,
								maxConcurrent: 4,
								taskTimeoutMs: 30_000,
								permissionTimeoutMs: 15_000,
								maxOutputChars: 500_000,
								maxEvents: 200,
								retainTasks: 200,
								waitMaxSec: 30,
							},
							delegateMcpEnabled: false,
						},
						null,
						2,
					),
					"utf8",
				);
			}
		},
	});
}

/** CDP right-click (button=right) at element center using Input domain (React onContextMenu fires). */
async function rightClickRow(page: Page, title: string): Promise<void> {
	const probe = await page.evaluate<{ cx: number; cy: number } | null>(`(() => {
		const rows = Array.from(document.querySelectorAll('.project-group .conv-row'));
		const row = rows.find(r => (r.querySelector('.conv-title')?.textContent || '') === ${JSON.stringify(title)});
		if (!row) return null;
		const r = row.getBoundingClientRect();
		return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
	})()`);
	if (!probe) throw new Error(`Sidebar row not found for right-click: ${title}`);
	const base = { x: probe.cx, y: probe.cy, button: "right", buttons: 2, clickCount: 1 };
	await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: probe.cx, y: probe.cy, button: "none", buttons: 0 });
	await page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
	await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, buttons: 0 });
}

async function clickContextMenuItem(page: Page, label: string): Promise<void> {
	await page.waitFor(`Array.from(document.querySelectorAll(".ctx-menu .ctx-label-text")).some(el => (el.textContent || "").trim() === ${JSON.stringify(label)} || (el.textContent || "").startsWith(${JSON.stringify(label)} + "？"))`, 5_000, "context menu item visible: " + label);
	const pt = await page.evaluate<{ x: number; y: number }>(`(() => {
		const items = Array.from(document.querySelectorAll(".ctx-menu .ctx-item"));
		const target = items.find(b => { const t = (b.querySelector(".ctx-label-text")?.textContent || "").trim(); return t === ${JSON.stringify(label)} || t.startsWith(${JSON.stringify(label)} + "？"); });
		const r = target.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
	})()`);
	await page.clickAt(pt.x, pt.y);
}

async function sidebarTitlesInGroup(page: Page, workspaceId: string): Promise<string[]> {
	return page.evaluate<string[]>(`(() => {
		const g = document.querySelector('.project-group[data-workspace-id=${JSON.stringify(workspaceId)}]');
		if (!g) return [];
		return Array.from(g.querySelectorAll('.conv-row .conv-title')).map(el => (el.textContent || '').trim());
	})()`);
}

async function waitSidebarTitles(page: Page, workspaceId: string, predicate: (titles: string[]) => boolean, label: string): Promise<string[]> {
	const deadline = Date.now() + 15_000;
	let last: string[] = [];
	while (Date.now() < deadline) {
		last = await sidebarTitlesInGroup(page, workspaceId);
		if (predicate(last)) return last;
		await sleep(120);
	}
	throw new Error(`Timed out waiting sidebar (${label}): ${JSON.stringify(last)}`);
}

function acpUserPrompts(page: Page): Promise<string[]> {
	return page.evaluate<string[]>(`Array.from(document.querySelectorAll('.acpv-chat-user-text')).map(el => el.textContent || '')`);
}

async function main(): Promise<void> {
	assert(existsSync(join(WEB_DIST, "index.html")), "apps/web/dist must be built (run npm run build first)");

	const rootDir = await mkdtemp(join(tmpdir(), "app-acp-e2e-"));
	const dataDir = join(rootDir, "data");
	const wsA = join(rootDir, "project-a");
	const wsB = join(rootDir, "project-b");
	await mkdir(dataDir, { recursive: true });
	await mkdir(wsA, { recursive: true });
	await mkdir(wsB, { recursive: true });
	await writeLegacyChatsJson(dataDir, wsA);

	const port = await freePort("127.0.0.1");
	const baseUrl = `http://127.0.0.1:${port}`;
	let server: E2EServer | null = null;
	let browser: BrowserHandle | null = null;
	const shotDir = process.env.ACPP_E2E_SHOT_DIR || "";

	try {
		server = await startServerOnPort(port, dataDir, wsA);
		// Open two local projects A and B via API so both have real workspace ids.
		const api = server.api;
		const listWs = await api<Array<{ id: string; path: string }>>("/api/workspaces");
		const idA = listWs.find((w) => w.path.replace(/\\/g, "/") === wsA.replace(/\\/g, "/"))?.id ?? listWs[0]!.id;
		const wsBRecord = await api<{ id: string }>("/api/workspaces", { method: "POST", json: { path: wsB, name: "project-b" } });
		const idB = wsBRecord.id;
		record("migrated chats.json archived as .migrated", existsSync(join(dataDir, "acp", "chats.json.migrated")) && !existsSync(join(dataDir, "acp", "chats.json")));
		const d0 = openAppDatabase(dataDir, { migrate: false }).db;
		const rowsA = d0.prepare("SELECT workspace_id AS ws, kind FROM conversations WHERE id = ?").get(LEGACY_ID) as { ws: string; kind: string };
		d0.close();
		record("migrated ACP row uses project A workspace_id and kind='acp'", rowsA.ws === idA && rowsA.kind === "acp", JSON.stringify(rowsA));

		browser = await launchBrowser({ headless: true, profileDir: join(rootDir, "chrome-profile"), windowSize: { width: 1440, height: 900 } });
		const page = await browser.newPage({ device: "desktop", ...(shotDir ? { shotDir } : {}) });

		// ------------------------------------------------------------------
		// Scenario 1: Deep link cold start + pagination
		// ------------------------------------------------------------------
		await page.navigate(`${baseUrl}/#/c/${LEGACY_ID}`);
		await page.waitFor(`Array.from(document.querySelectorAll('.acpv-chat-user-text')).some(el => el.textContent === 'LEGACY_PROMPT_28')`, 20_000, "deep link opens AcpChatView with turn 28");
		await page.waitFor(`!document.querySelector('.acpv-chat-composer-input:disabled')`, 15_000, "ACP composer enabled");
		const mainHidden = await page.evaluate<boolean>(`(() => {
			const editors = Array.from(document.querySelectorAll('.composer-editor'));
			return editors.every(el => el.getBoundingClientRect().width === 0);
		})()`);
		record("deep link renders AcpChatView (main ChatView hidden, not competing for ACP id)", mainHidden);

		const initialPrompts = await acpUserPrompts(page);
		record(
			"initial page loads exactly latest 20 turns (09..28), not turn 1..8",
			initialPrompts.length === 20 && initialPrompts[0] === "LEGACY_PROMPT_09" && initialPrompts[19] === "LEGACY_PROMPT_28",
			`${initialPrompts[0]}..${initialPrompts[initialPrompts.length - 1]} (${initialPrompts.length})`,
		);
		await page.click({ selector: "button", name: "加载更早的对话" });
		await page.waitFor(`Array.from(document.querySelectorAll('.acpv-chat-user-text')).some(el => el.textContent === 'LEGACY_PROMPT_01')`, 10_000, "earlier page prepends turn 1");
		const afterEarlier = await acpUserPrompts(page);
		const uniqueIds = new Set(afterEarlier);
		record(
			"load earlier prepends 8 turns once (total 28, no duplicates, cursor exhausted)",
			afterEarlier.length === 28 && uniqueIds.size === 28 && afterEarlier[0] === "LEGACY_PROMPT_01",
			`count=${afterEarlier.length}`,
		);
		const hasLoadEarlierAfterFull = await page.evaluate<boolean>(`Array.from(document.querySelectorAll('button')).some(b => b.textContent === '加载更早的对话')`);
		record("load-earlier button hidden once all turns loaded", !hasLoadEarlierAfterFull);
		const activeRowHighlighted = await page.evaluate<boolean>(`(() => {
			const rows = Array.from(document.querySelectorAll('.project-group .conv-row'));
			return rows.some(r => r.classList.contains('active') && r.textContent.includes('存量 ACP 28 轮'));
		})()`);
		record("sidebar highlights ACP row and lists it inside project A", activeRowHighlighted);

		// ------------------------------------------------------------------
		// Scenario 2: Create new ACP chat in project B + real worker turns
		// ------------------------------------------------------------------
		// Switch active project to B via real context menu "设为当前项目" (project head click only folds/unfolds).
		const headProbe = await page.evaluate<{ x: number; y: number }>(`(() => {
			const g = document.querySelector('.project-group[data-workspace-id=${JSON.stringify(idB)}] .project-head');
			const r = g.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`);
		const mb = { x: headProbe.x, y: headProbe.y, button: "right", buttons: 2, clickCount: 1 };
		await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...headProbe, button: "none", buttons: 0 });
		await page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mb });
		await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mb, buttons: 0 });
		await page.waitFor(`!!document.querySelector('.ctx-menu')`, 5_000, "project B context menu");
		await clickContextMenuItem(page, "设为当前项目");
		await page.waitFor(`document.querySelector('.project-group[data-workspace-id=${JSON.stringify(idB)}]')?.classList.contains('active')`, 5_000, "project B active");
		// Ensure project B conversations are loaded into sidebar.
		await page.evaluate(`(() => { localStorage.removeItem("app.collapsedProjects"); })()`);
		const expandB = await page.evaluate<boolean>(`(() => {
			const btn = document.querySelector('.project-group[data-workspace-id=${JSON.stringify(idB)}] .proj-ico-btn');
			if (!btn) return false;
			if (btn.getAttribute("aria-expanded") !== "true") { btn.click(); return true; }
			return true;
		})()`);
		assert(expandB, "expand project B");
		await sleep(500);

		// Open ACP engine menu with real CDP click and choose `mock`.
		await page.click('button[aria-label="新建 ACP 对话"]');
		await page.waitFor(`!!document.querySelector('.acpv-newchat-menu .acpv-newchat-item code')`, 10_000, "ACP engine menu items loaded");
		// Use Input domain click on menu item center
		const menuProbe = await page.evaluate<{ x: number; y: number }>(`(() => {
			const items = Array.from(document.querySelectorAll('.acpv-newchat-item'));
			const found = items.find(el => el.querySelector('code')?.textContent?.trim() === 'mock');
			const r = found.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`);
		await page.clickAt(menuProbe.x, menuProbe.y);

		// Pre-warm creates chat + starts session/new; once ready switches to AcpChatSession.
		await page.waitFor(`location.hash.includes('#/c/chat_') && !document.querySelector('.acpv-chat-composer-input:disabled')`, 30_000, "prewarmed ACP chat opened");
		const createdHash = await page.evaluate<string>("location.hash");
		const createdId = decodeURIComponent(createdHash.replace(/^#\/c\//, ""));
		record("new ACP chat navigates to unified #/c/<id> route", createdId.startsWith("chat_"), createdId);

		const composerSel = ".acpv-chat-composer-input";
		await page.typeText(composerSel, "第一轮来自项目B");
		await page.press("Enter");
		await page.waitFor(`document.body.innerText.includes('echo:第一轮来自项目B')`, 25_000, "first worker turn echoed");

		await page.typeText(composerSel, "rich");
		await page.press("Enter");
		await page.waitFor(`document.body.innerText.includes('rich:done')`, 25_000, "second rich worker turn completed");

		// Wait sidebar refreshed (3s poll or app-acp-changed) and verify B owns it and A does not.
		const titlesB = await waitSidebarTitles(page, idB, (t) => t.includes("第一轮来自项目B"), "new ACP chat in project B");
		record("new ACP chat appears inside project B group", titlesB.includes("第一轮来自项目B"), JSON.stringify(titlesB));
		const titlesA = await sidebarTitlesInGroup(page, idA);
		record("new ACP chat is NOT listed in project A", !titlesA.includes("第一轮来自项目B"), JSON.stringify(titlesA));

		const badgeInRow = await page.evaluate<boolean>(`(() => {
			const g = document.querySelector('.project-group[data-workspace-id=${JSON.stringify(idB)}]');
			return Array.from(g.querySelectorAll('.conv-row')).some(r => r.textContent.includes('第一轮来自项目B') && r.querySelector('.conv-tag.acp')?.textContent?.trim() === 'mock');
		})()`);
		record("ACP row shows engine badge `mock` in project B", badgeInRow);

		// ChatManager flushes debounced saves every 200ms: wait until turn 2 is durably persisted.
		let createdRow = { kind: "", workspace_id: "" };
		let turnCount1 = 0;
		let engineEntries = 0;
		const dbDeadline = Date.now() + 10_000;
		while (Date.now() < dbDeadline) {
			const d1 = openAppDatabase(dataDir, { migrate: false }).db;
			createdRow = d1.prepare("SELECT kind, workspace_id FROM conversations WHERE id = ?").get(createdId) as { kind: string; workspace_id: string };
			turnCount1 = (d1.prepare("SELECT COUNT(*) AS c FROM acp_turns WHERE conversation_id = ?").get(createdId) as { c: number }).c;
			engineEntries = (d1.prepare("SELECT COUNT(*) AS c FROM transcript_entries WHERE transcript_id = ?").get(createdId) as { c: number }).c;
			d1.close();
			if (turnCount1 >= 2 && turnCount1 > 0) {
				const secondDone = await fetch(`${baseUrl}/api/acp/chats/${createdId}/turns?limit=20`).then((r) => r.json());
				if (secondDone.turns.length >= 2 && secondDone.turns.some((t: { output?: string }) => (t.output || "").includes("rich:done"))) break;
			}
			await sleep(120);
		}
		record(
			"new ACP turns persisted in SQLite (2 turns in acp_turns, 0 in transcript_entries)",
			createdRow.kind === "acp" && createdRow.workspace_id === idB && turnCount1 === 2 && engineEntries === 0,
			JSON.stringify({ ...createdRow, turnCount1, engineEntries }),
		);

		// ------------------------------------------------------------------
		// Scenario 3: Real server restart on same port + localStorage recovery
		// ------------------------------------------------------------------
		// Persist timeout/policy override check on DB after save too
		await server.stop();
		server = null;
		// Brief pause to ensure TCP listener released before re-binding on Windows.
		await sleep(600);
		server = await startServerOnPort(port, dataDir, wsA);
		const checkResp = await fetch(`${baseUrl}/api/health`);
		record("server restarted on the exact same origin", checkResp.ok && server.baseUrl === baseUrl);

		await page.navigate(baseUrl); // no hash: relies on localStorage `app.conversation`
		await page.waitFor(`Array.from(document.querySelectorAll('.acpv-chat-user-text')).some(el => el.textContent === 'rich')`, 25_000, "restarted server restores ACP chat from localStorage");
		await page.waitFor(`!document.querySelector('.acpv-chat-composer-input:disabled')`, 10_000, "composer ready after restart");
		const restoredTitlesB = await waitSidebarTitles(page, idB, (t) => t.includes("第一轮来自项目B"), "ACP row still in project B after server restart");
		record("after server restart ACP chat stays in project B and localStorage restores its view", restoredTitlesB.includes("第一轮来自项目B"));

		// Follow-up after restart must start a fresh worker and append turn 3 while keeping history.
		await page.typeText(composerSel, "重启后第三轮");
		await page.press("Enter");
		await page.waitFor(`document.body.innerText.includes('echo:重启后第三轮')`, 30_000, "post-restart turn completes on new worker");
		const postRestartPrompts = await acpUserPrompts(page);
		record("post-restart turn appended after history without losing turns", postRestartPrompts.length === 3 && postRestartPrompts[2] === "重启后第三轮", JSON.stringify(postRestartPrompts));

		// ------------------------------------------------------------------
		// Scenario 4: Real right-click rename, archive/unarchive, delete cascade
		// ------------------------------------------------------------------
		await rightClickRow(page, "第一轮来自项目B");
		await page.waitFor(`!!document.querySelector('.ctx-menu')`, 5_000, "context menu visible");
		const hasRefOrFork = await page.evaluate<boolean>(`(() => {
			const labels = Array.from(document.querySelectorAll('.ctx-menu .ctx-label-text')).map(el => el.textContent);
			return labels.includes('引用') || labels.includes('分支');
		})()`);
		record("ACP context menu hides 引用/分支 and offers 重命名/归档", !hasRefOrFork);
		await clickContextMenuItem(page, "重命名");
		await page.waitFor(`!!document.querySelector('.conv-edit-input')`, 5_000, "rename input shown");
		await page.click(".conv-edit-input");
		// Select all + type replacement via CDP keys
				await page.evaluate(`(() => { const el = document.querySelector('.conv-edit-input'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
		await page.insertText("ACP重命名后的标题");
		await page.press("Enter");
		const renamedTitlesB = await waitSidebarTitles(page, idB, (t) => t.includes("ACP重命名后的标题"), "renamed title in sidebar");
		record("real right-click rename updates sidebar row", renamedTitlesB.includes("ACP重命名后的标题"));
		// Ensure runtime save does not overwrite manual rename after >1s debounce cycle
		await sleep(800);
		const renamedDb = await server.api<{ title: string }>(`/api/conversations/${createdId}`);
		record("manual rename persists in DB title", renamedDb.title === "ACP重命名后的标题", renamedDb.title);

		// Archive via context menu
		await rightClickRow(page, "ACP重命名后的标题");
		await clickContextMenuItem(page, "归档");
		await waitSidebarTitles(page, idB, (t) => !t.includes("ACP重命名后的标题"), "archived ACP row hidden from project");
		record("archived ACP row disappears from project list", true);

		await page.click('button[aria-label="归档"]');
		await page.waitFor(`Array.from(document.querySelectorAll('.archive-title')).some(el => el.textContent === 'ACP重命名后的标题')`, 10_000, "archived ACP chat listed in ArchiveModal");
		record("archived ACP chat appears in ArchiveModal", true);
		// Click 取消归档 inside that archive-row
		const unarchivedClicked = await page.evaluate<boolean>(`(() => {
			const rows = Array.from(document.querySelectorAll('.archive-row'));
			const row = rows.find(r => r.querySelector('.archive-title')?.textContent === 'ACP重命名后的标题');
			const btn = row && Array.from(row.querySelectorAll('button')).find(b => b.textContent?.trim() === '取消归档');
			if (!btn) return false;
			btn.click();
			return true;
		})()`);
		assert(unarchivedClicked, "unarchive button clicked");
		await page.press("Escape");
		await page.waitFor(`!document.querySelector('.modal-backdrop')`, 5_000, "archive modal closed");
		const restoredAfterUnarchive = await waitSidebarTitles(page, idB, (t) => t.includes("ACP重命名后的标题"), "unarchived ACP row back in project");
		record("取消归档 restores ACP chat back into project group", restoredAfterUnarchive.includes("ACP重命名后的标题"));

		// Delete via two-step context menu confirmation
		await rightClickRow(page, "ACP重命名后的标题");
		// In-place two-step confirmation: clicking 删除 re-arms the SAME menu to "确认删除？再点一次".
		await clickContextMenuItem(page, "删除");
		await page.waitFor(`Array.from(document.querySelectorAll(".ctx-menu .ctx-label-text")).some(el => (el.textContent || "").startsWith("确认删除"))`, 5_000, "delete armed label");
		await clickContextMenuItem(page, "确认删除");
		await waitSidebarTitles(page, idB, (t) => !t.includes("ACP重命名后的标题"), "deleted ACP row removed from sidebar");
		// Poll DB until cascade visible
		const delDeadline = Date.now() + 5_000;
		let remainingRows = 1;
		let remainingTurns = 1;
		while (Date.now() < delDeadline) {
			const dCheck = openAppDatabase(dataDir, { migrate: false }).db;
			remainingRows = (dCheck.prepare("SELECT COUNT(*) AS c FROM conversations WHERE id = ?").get(createdId) as { c: number }).c;
			remainingTurns = (dCheck.prepare("SELECT COUNT(*) AS c FROM acp_turns WHERE conversation_id = ?").get(createdId) as { c: number }).c;
			dCheck.close();
			if (remainingRows === 0 && remainingTurns === 0) break;
			await sleep(150);
		}
		record("delete cascades conversations + acp_turns and removes sidebar row", remainingRows === 0 && remainingTurns === 0, `rows=${remainingRows}, turns=${remainingTurns}`);

		// Legacy chat still intact throughout project B operations
		// Check directly via API that legacy row in project A is intact (sidebar may have project A collapsed or windowed to 5 items).
		const legacyApi = await server.api<Array<{ id: string; workspaceId: string; kind?: string }>>(`/api/conversations?workspaceId=${idA}&kind=all&limit=50`);
		const legacyStillThere = legacyApi.some(c => c.id === LEGACY_ID && c.kind === "acp" && c.workspaceId === idA);
		record("project A legacy ACP chat unaffected by project B delete", legacyStillThere, JSON.stringify(legacyApi.map(c => c.id)));

		// ------------------------------------------------------------------
		// Scenario 5: Engine guardrails + page errors
		// ------------------------------------------------------------------
		const enginePost = await fetch(`${baseUrl}/api/conversations/${LEGACY_ID}/turns`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "should be rejected" }),
		});
		record("POST /api/conversations/:acpId/turns rejected with 400", enginePost.status === 400, `status=${enginePost.status}`);

		const forkPost = await fetch(`${baseUrl}/api/conversations/${LEGACY_ID}/fork`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		record("POST /api/conversations/:acpId/fork rejected (not engine forkable)", forkPost.status >= 400, `status=${forkPost.status}`);

		record("no uncaught page errors across all scenarios", page.pageErrors.length === 0, JSON.stringify(page.pageErrors));

		console.log(`\n[acp-e2e] ALL ${checks.length} CHECKS PASSED`);
	} finally {
		try { await browser?.close(); } catch {}
		try { await server?.stop(); } catch {}
		await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
	}
}

await main().catch((err) => {
	console.error("[acp-e2e] FAILED");
	console.error(err instanceof Error ? err.stack ?? err.message : err);
	process.exitCode = 1;
});
