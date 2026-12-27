/**
 * Mobile UI E2E verification via headless Chrome + CDP against an isolated real server.
 * Usage: node scripts/mobile-ui-e2e.mjs [baseUrl]
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
	return new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = srv.address().port;
			srv.close(() => resolvePort(port));
		});
		srv.on("error", reject);
	});
}

class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.id = 1;
		this.pending = new Map();
		ws.addEventListener("message", (e) => {
			const m = JSON.parse(String(e.data));
			if (m.id && this.pending.has(m.id)) {
				const { res, rej } = this.pending.get(m.id);
				this.pending.delete(m.id);
				m.error ? rej(new Error(m.error.message)) : res(m.result);
			}
		});
	}
	static async connect(url) {
		const ws = new WebSocket(url);
		await new Promise((res, rej) => {
			ws.addEventListener("open", res, { once: true });
			ws.addEventListener("error", rej, { once: true });
		});
		return new Cdp(ws);
	}
	send(method, params = {}) {
		const id = this.id++;
		return new Promise((res, rej) => {
			this.pending.set(id, { res, rej });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}
	async eval(expression) {
		const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) throw new Error("Eval error: " + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
		return r.result.value;
	}
}

async function main() {
	const shotDir = join(repoRoot, ".tmp-mobile-shots");
	await mkdir(shotDir, { recursive: true });
	let serverProc = null;
	const tempRoot = await mkdtemp(join(tmpdir(), "keel-mobile-e2e-"));
	let baseUrl = process.argv[2];
	if (!baseUrl) {
		const port = await freePort();
		baseUrl = `http://127.0.0.1:${port}`;
		serverProc = spawn(
			process.execPath,
			["--import", "tsx", join(repoRoot, "apps/server/src/main.ts"), "--port", String(port), "--host", "127.0.0.1", "--data-dir", join(tempRoot, "data"), "--web-dist", join(repoRoot, "apps/web/dist")],
			{ cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
		);
		for (let i = 0; i < 80; i++) {
			try { if ((await fetch(baseUrl + "/api/health")).ok) break; } catch {}
			await sleep(200);
		}
	}

	const cdpPort = await freePort();
	const chrome = spawn("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", [
		"--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
		`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${join(tempRoot, "chrome")}`, "about:blank",
	], { stdio: "ignore" });

	let cdp;
	try {
		let targets = [];
		for (let i = 0; i < 50; i++) {
			try { targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json(); if (targets.length) break; } catch {}
			await sleep(150);
		}
		cdp = await Cdp.connect(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
		await cdp.send("Page.enable");
		await cdp.send("Runtime.enable");

		const results = [];
		const check = (name, cond, extra = "") => {
			results.push({ name, ok: !!cond, extra });
			console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra && Object.keys(extra).length ? " — " + JSON.stringify(extra) : ""}`);
		};
		const click = async (selector) => {
			const ok = await cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
			await sleep(380);
			return ok;
		};
		const shot = async (name) => {
			const r = await cdp.send("Page.captureScreenshot", { format: "png" });
			await writeFile(join(shotDir, name + ".png"), Buffer.from(r.data, "base64"));
		};
		const overflowCheck = async (label) => {
			const info = await cdp.eval(`(() => ({ docW: document.documentElement.scrollWidth, winW: window.innerWidth }))()`);
			check(`${label}: no page overflow`, info.docW <= info.winW + 1, info);
		};

		for (const vp of [{ w: 390, h: 844, label: "390x844" }, { w: 360, h: 740, label: "360x740" }]) {
			await cdp.send("Emulation.setDeviceMetricsOverride", { width: vp.w, height: vp.h, deviceScaleFactor: 2, mobile: true });
			await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
			await cdp.send("Page.navigate", { url: baseUrl });
			await sleep(2500);

			const home = await cdp.eval(`({
				bottomNavAbsent: !document.querySelector('.mobile-nav'),
				leftBtn: !!document.querySelector('[aria-label="左侧栏"]'),
				newChatBtn: !!document.querySelector('.mobile-top-new-chat'),
				rightBtn: !!document.querySelector('[aria-label="右侧面板"]'),
				newChatVisible: document.querySelector('.mobile-top-new-chat') ? getComputedStyle(document.querySelector('.mobile-top-new-chat')).display !== 'none' : false
			})`);
			check(`${vp.label} topbar mobile buttons & no bottom tabs`, home.bottomNavAbsent && home.leftBtn && home.newChatBtn && home.rightBtn && home.newChatVisible, home);
			await overflowCheck(vp.label + " home");
			await shot(`${vp.label}-home`);

			// Composer button sizes uniform
			const chipSizes = await cdp.eval(`(() => {
				const els = [...document.querySelectorAll('.composer-tools .chip, .composer-tools .icon-btn, .composer-tools .send-btn')]
					.filter(el => el.getBoundingClientRect().width > 0);
				const hs = [...new Set(els.map(el => Math.round(el.getBoundingClientRect().height)))];
				const ws = els.filter(el => el.classList.contains('icon-btn') || el.classList.contains('send-btn')).map(el => Math.round(el.getBoundingClientRect().width));
				return { heights: hs, iconWidths: [...new Set(ws)], count: els.length };
			})()`);
			check(`${vp.label} composer chips/buttons uniform 32px height`, chipSizes.count >= 4 && chipSizes.heights.length === 1 && chipSizes.heights[0] === 32, chipSizes);
			const leftLabels = await cdp.eval(`([...document.querySelectorAll(".composer-tools-left .chip")].map(el => Math.round(el.getBoundingClientRect().width)))`);
			check(`${vp.label} left chips not crushed (min width >= 56px)`, leftLabels.length === 3 && leftLabels.every(w => w >= 56), { leftLabels });

			// Sessions drawer via topbar left button
			await click('[aria-label="左侧栏"]');
			const leftOpen = await cdp.eval(`!!document.querySelector('.mobile-left-drawer-wrap.open')`);
			check(`${vp.label} left sessions drawer opens`, leftOpen);
			await shot(`${vp.label}-drawer`);
			// Close via topbar left toggle
			await click('[aria-label="左侧栏"]');
			check(`${vp.label} left drawer toggles closed`, await cdp.eval(`!document.querySelector('.mobile-left-drawer-wrap.open')`));

			// Workbench via topbar right button
			await click('[aria-label="右侧面板"]');
			const wb = await cdp.eval(`(() => {
				const p = document.querySelector('.right-panel');
				const scrim = document.querySelector('.mobile-drawer-scrim');
				if (!p) return null;
				const r = p.getBoundingClientRect();
				const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 100);
				return {
					open: !!document.querySelector('.layout.mobile-right-open'),
					bg: getComputedStyle(p).backgroundColor,
					scrimPresent: !!scrim,
					hitInsideWorkbench: p.contains(hit),
					z: getComputedStyle(p).zIndex
				};
			})()`);
			check(`${vp.label} workbench opaque, no scrim, clickable`, wb?.open && !wb.scrimPresent && wb.hitInsideWorkbench && !/rgba\([^)]*,\s*0?\.\d+\)/.test(wb.bg), wb);
			await shot(`${vp.label}-workbench`);
			await click('[aria-label="右侧面板"]');

			// Settings via topbar settings button
			await click('[aria-label="左侧栏"]');
			await click('.mobile-left-drawer-wrap .sidebar-footer button[aria-label="设置"]');
			const settingsHome = await cdp.eval(`({
				open: !!document.querySelector('.settings-modal'),
				index: !!document.querySelector('.settings-mobile-index'),
				rows: document.querySelectorAll('.settings-mobile-row').length,
				bg: getComputedStyle(document.querySelector('.settings-layout')).backgroundColor
			})`);
			check(`${vp.label} settings mobile index from topbar`, settingsHome.open && settingsHome.index && settingsHome.rows >= 10, settingsHome);
			await overflowCheck(vp.label + " settings-index");
			await shot(`${vp.label}-settings-index`);

			await click('.settings-mobile-row[aria-label="系统提示词"]');
			check(`${vp.label} settings drill-down`, await cdp.eval(`!!document.querySelector('.settings-layout.mobile-detail') && !!document.querySelector('.settings-mobile-back')`));
			await overflowCheck(vp.label + " settings-detail");
			await click(".settings-mobile-back");
			check(`${vp.label} settings back to index`, await cdp.eval(`!!document.querySelector('.settings-layout.mobile-index')`));
			await click('.settings-modal .modal-close');
			check(`${vp.label} settings closes`, await cdp.eval(`!document.querySelector('.settings-modal')`));

			// Topbar new chat button opens new conversation and closes drawer
			await click('[aria-label="左侧栏"]');
			await click('.mobile-top-new-chat');
			check(`${vp.label} topbar new chat resets & closes drawer`, await cdp.eval(`!document.querySelector('.mobile-left-drawer-wrap.open')`));
		}
		if (results.some((r) => !r.ok)) process.exitCode = 1;
	} finally {
		try { cdp?.ws.close(); } catch {}
		chrome.kill();
		if (serverProc) serverProc.kill();
		await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
	}
}

main().catch((e) => { console.error(e); process.exit(1); });
