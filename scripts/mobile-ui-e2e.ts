/**
 * 移动端（真机形态视口）UI E2E：真实服务端 + 真实 Chrome + 设备档案（390x844 / 360x740）。
 * 真机接入（复用同一套断言，不套设备档案）：
 *   adb forward tcp:9222 localabstract:chrome_devtools_remote
 *   E2E_CDP_URL=http://127.0.0.1:9222 npx tsx scripts/mobile-ui-e2e.ts
 *
 * 运行：npx tsx scripts/mobile-ui-e2e.ts
 */
import { resolveDevice, runE2E, sleep, type DeviceName, type Target } from "./e2e-kit/index.js";

const VIEWPORTS: DeviceName[] = ["mobile-390", "mobile-360"];
const LEFT_TOGGLE: Target = { selector: '[aria-label="左侧栏"]' };
const RIGHT_TOGGLE: Target = { selector: '[aria-label="右侧面板"]' };

/** 真机 attach 模式下不覆盖设备自身 metrics */
const attached = Boolean(process.env.E2E_CDP_URL);

await runE2E({ label: "mobile-ui", device: "mobile-390" }, async (e2e) => {
	const { page, check } = e2e;

	const overflowCheck = async (label: string) => {
		const info = await page.evaluate<{ docW: number; winW: number }>(`({ docW: document.documentElement.scrollWidth, winW: window.innerWidth })`);
		check.check(`${label}: no page overflow`, info.docW <= info.winW + 1, info);
	};

	for (const name of VIEWPORTS) {
		const device = resolveDevice(attached ? undefined : name);
		const vp = { label: device.label, width: device.width, height: device.height };
		if (!attached) await page.useDevice(device);

		await page.navigate(e2e.baseUrl);
		await page.waitFor(`!!document.querySelector('.composer-editor[role="textbox"]')`, 20_000, "composer mounted");
		await sleep(600);

		const home = await page.evaluate<{
			bottomNavAbsent: boolean;
			leftBtn: boolean;
			newChatBtn: boolean;
			rightBtn: boolean;
			newChatVisible: boolean;
		}>(`(() => {
			const btn = (sel) => document.querySelector(sel);
			const newChat = btn(".mobile-top-new-chat");
			return {
				bottomNavAbsent: !btn(".mobile-nav"),
				leftBtn: !!btn('[aria-label="左侧栏"]'),
				newChatBtn: !!newChat,
				rightBtn: !!btn('[aria-label="右侧面板"]'),
				newChatVisible: newChat ? getComputedStyle(newChat).display !== "none" : false,
			};
		})()`);
		check.check(`${vp.label} topbar mobile buttons & no bottom tabs`, home.bottomNavAbsent && home.leftBtn && home.newChatBtn && home.rightBtn && home.newChatVisible, home);
		await overflowCheck(`${vp.label} home`);
		await page.screenshot(`${vp.label}-home`);

		// 输入区按钮尺寸统一（32px 高）、左侧 chip 不被压扁
		const chipSizes = await page.evaluate<{ heights: number[]; iconWidths: number[]; count: number }>(`(() => {
			const els = [...document.querySelectorAll(".composer-tools .chip, .composer-tools .icon-btn, .composer-tools .send-btn")].filter((el) => el.getBoundingClientRect().width > 0);
			const hs = [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().height)))];
			const ws = els.filter((el) => el.classList.contains("icon-btn") || el.classList.contains("send-btn")).map((el) => Math.round(el.getBoundingClientRect().width));
			return { heights: hs, iconWidths: [...new Set(ws)], count: els.length };
		})()`);
		check.check(`${vp.label} composer chips/buttons uniform 32px height`, chipSizes.count >= 4 && chipSizes.heights.length === 1 && chipSizes.heights[0] === 32, chipSizes);
		const leftLabels = await page.evaluate<number[]>(`[...document.querySelectorAll(".composer-tools-left .chip")].map((el) => Math.round(el.getBoundingClientRect().width))`);
		check.check(`${vp.label} left chips not crushed (min width >= 56px)`, leftLabels.length === 3 && leftLabels.every((w) => w >= 56), { leftLabels });

		// 左侧会话抽屉：真实点击 topbar 按钮打开 → 抽屉自带关闭按钮收起
		await page.click(LEFT_TOGGLE);
		await page.waitFor(`!!document.querySelector('.mobile-left-drawer-wrap.open')`, 5_000, "left drawer open");
		await page.waitFor(
			`(() => { const r = document.querySelector(".mobile-left-drawer-wrap").getBoundingClientRect(); return r.width > 0 && r.left >= -2; })()`,
			5_000,
			"left drawer slide-in settled",
		);
		check.check(`${vp.label} left sessions drawer opens`, true);
		await page.screenshot(`${vp.label}-drawer`);
		await page.click({ selector: '.mobile-drawer-head button[aria-label="关闭会话侧栏"]' });
		await page.waitFor(`!document.querySelector('.mobile-left-drawer-wrap.open')`, 5_000, "left drawer closed");
		check.check(`${vp.label} left drawer closes via its own close button`, true);

		// 工作台（右侧面板）：真实点击打开 → 不透明、无 scrim、可点击 → 关闭
		await page.click(RIGHT_TOGGLE);
		await page.waitFor(`!!document.querySelector('.layout.mobile-right-open')`, 5_000, "workbench open");
		await page.waitFor(
			`(() => { const r = document.querySelector(".right-panel").getBoundingClientRect(); return r.width > 0 && r.left >= -2 && r.right <= window.innerWidth + 2; })()`,
			5_000,
			"workbench slide-in settled",
		);
		const wb = await page.evaluate<{ open: boolean; bg: string; scrimPresent: boolean; hitInsideWorkbench: boolean; hitTag: string | null; z: string } | null>(`(() => {
			const p = document.querySelector(".right-panel");
			if (!p) return null;
			const r = p.getBoundingClientRect();
			const cx = r.left + r.width / 2;
			const cy = r.top + r.height / 2;
			const hit = document.elementFromPoint(cx, cy);
			return {
				open: !!document.querySelector(".layout.mobile-right-open"),
				bg: getComputedStyle(p).backgroundColor,
				scrimPresent: !!document.querySelector(".mobile-drawer-scrim"),
				hitInsideWorkbench: !!hit && (p.contains(hit) || !!hit.closest(".mobile-workbench-head")),
				hitTag: hit ? hit.tagName + "." + String(hit.className || "").slice(0, 60) : null,
				z: getComputedStyle(p).zIndex,
			};
		})()`);
		check.check(`${vp.label} workbench opaque, no scrim, clickable`, wb && wb.open && !wb.scrimPresent && wb.hitInsideWorkbench && !/rgba\([^)]*,\s*0?\.\d+\)/.test(wb.bg), wb);
		await page.screenshot(`${vp.label}-workbench`);
		await page.click({ selector: '.mobile-workbench-head button[aria-label="关闭工作台"]' });
		await page.waitFor(`!document.querySelector('.layout.mobile-right-open')`, 5_000, "workbench closed");
		check.check(`${vp.label} workbench closes`, true);

		// 设置弹窗：从抽屉进入 → 移动端索引 → 二级页 → 返回 → 关闭
		await page.click(LEFT_TOGGLE);
		await page.waitFor(`!!document.querySelector('.mobile-left-drawer-wrap.open')`, 5_000, "left drawer reopen");
		await page.waitFor(
			`(() => { const r = document.querySelector(".mobile-left-drawer-wrap").getBoundingClientRect(); return r.width > 0 && r.left >= -2; })()`,
			5_000,
			"left drawer slide-in settled",
		);
		await page.click({ selector: '.mobile-left-drawer-wrap .sidebar-footer button[aria-label="设置"]' });
		await page.waitFor(`!!document.querySelector('.settings-modal')`, 8_000, "settings modal open");
		const settingsHome = await page.evaluate<{ open: boolean; index: boolean; rows: number; bg: string }>(`(() => ({
			open: !!document.querySelector(".settings-modal"),
			index: !!document.querySelector(".settings-mobile-index"),
			rows: document.querySelectorAll(".settings-mobile-row").length,
			bg: getComputedStyle(document.querySelector(".settings-layout")).backgroundColor,
		}))()`);
		check.check(`${vp.label} settings mobile index from drawer`, settingsHome.open && settingsHome.index && settingsHome.rows >= 10, settingsHome);
		await overflowCheck(`${vp.label} settings-index`);
		await page.screenshot(`${vp.label}-settings-index`);

		await page.click({ selector: '.settings-mobile-row[aria-label="系统提示词"]' });
		await page.waitFor(`!!document.querySelector('.settings-layout.mobile-detail') && !!document.querySelector('.settings-mobile-back')`, 5_000, "settings drill-down");
		check.check(`${vp.label} settings drill-down`, true);
		await overflowCheck(`${vp.label} settings-detail`);
		await page.click({ selector: ".settings-mobile-back" });
		await page.waitFor(`!!document.querySelector('.settings-layout.mobile-index')`, 5_000, "settings back to index");
		check.check(`${vp.label} settings back to index`, true);
		await page.click({ selector: ".settings-modal .modal-close" });
		await page.waitFor(`!document.querySelector('.settings-modal')`, 5_000, "settings closed");
		check.check(`${vp.label} settings closes`, true);

		// topbar 新建对话：可直接点击（真机操作路径，抽屉此时是关闭的）
		await page.click({ selector: ".mobile-top-new-chat" });
		const afterNew = await page.evaluate<{ drawerOpen: boolean; composer: boolean }>(`({ drawerOpen: !!document.querySelector(".mobile-left-drawer-wrap.open"), composer: !!document.querySelector(".composer-editor") })`);
		check.check(`${vp.label} topbar new chat reaches composer with drawer closed`, !afterNew.drawerOpen && afterNew.composer, afterNew);
	}
});
