/**
 * 页面对象：把 CDP 的 Runtime/Input/Emulation 域封装成「像用户一样操作」的原语。
 *
 * 设计要点：
 * - 点击走 Input.dispatchMouseEvent（moved → pressed → released），并先做可见性 + elementFromPoint 命中校验，
 *   被遮挡/被禁用的元素会明确报错，而不是像 el.click() 那样静默通过；
 * - 输入走 Input.insertText，按键走 Input.dispatchKeyEvent，保持真实输入管线（React 合成事件可感知）；
 * - 定位支持 CSS 选择器、role + accessible name、data-testid、文本片段。
 */
import type { CdpClient, ConsoleMessage } from "./cdp.js";
import type { DeviceProfile } from "./device.js";
import { sleep, waitFor as poll } from "./net.js";

export type Target =
	| string
	| { selector: string; name?: string }
	| { role: string; name?: string }
	| { testId: string }
	| { text: string };

const FIND_HELPER = `(() => {
	const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
	const implicitRole = (el) => {
		const tag = el.tagName;
		if (tag === "BUTTON") return "button";
		if (tag === "A" && el.hasAttribute("href")) return "link";
		if (tag === "INPUT") {
			const t = (el.getAttribute("type") || "text").toLowerCase();
			if (t === "checkbox" || t === "radio") return t;
			if (t === "submit" || t === "button") return "button";
			return "textbox";
		}
		if (tag === "TEXTAREA") return "textbox";
		if (tag === "SELECT") return "combobox";
		if (tag === "IMG") return "img";
		if (/^H[1-6]$/.test(tag)) return "heading";
		return "";
	};
	const accessibleName = (el) =>
		norm(
			el.getAttribute("aria-label") ||
				el.getAttribute("title") ||
				el.getAttribute("placeholder") ||
				el.getAttribute("alt") ||
				el.textContent ||
				"",
		);
	const find = (target) => {
		if (typeof target === "string") return document.querySelector(target);
		if (!target) return null;
		if (target.testId) return document.querySelector('[data-testid="' + target.testId + '"]');
		if (target.selector) {
			const list = [...document.querySelectorAll(target.selector)];
			if (!target.name) return list[0] || null;
			return list.find((el) => accessibleName(el).includes(target.name)) || null;
		}
		if (target.role) {
			const all = [...document.querySelectorAll('[role],button,a,input,textarea,select,h1,h2,h3,h4,h5,h6,img')];
			for (const el of all) {
				const role = el.getAttribute("role") || implicitRole(el);
				if (role !== target.role) continue;
				if (!target.name || accessibleName(el).includes(target.name)) return el;
			}
			return null;
		}
		if (target.text) {
			const all = [...document.querySelectorAll('button,a,[role="button"],[role="option"],[role="tab"],label,li,span,div,p')];
			for (const el of all) {
				if (norm(el.textContent).includes(target.text)) return el;
			}
			return null;
		}
		return null;
	};
	return find;
})()`;

const PROBE_EXPR = (target: Target) => `(() => {
	const find = ${FIND_HELPER};
	const el = find(${JSON.stringify(target)});
	if (!el) return { found: false };
	el.scrollIntoView({ block: "center", inline: "center" });
	const r = el.getBoundingClientRect();
	const cx = Math.round((r.left + r.right) / 2);
	const cy = Math.round((r.top + r.bottom) / 2);
	const inViewport = cx >= 0 && cx <= window.innerWidth && cy >= 0 && cy <= window.innerHeight;
	const visible = r.width > 0 && r.height > 0 && inViewport;
	const hit = visible ? document.elementFromPoint(cx, cy) : null;
	const hitsSelf = !!hit && (hit === el || el.contains(hit) || hit.contains(el));
	return {
		found: true,
		visible,
		cx,
		cy,
		rect: { left: r.left, top: r.top, width: r.width, height: r.height },
		hitsSelf,
		disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
		blockedBy: hit && !hitsSelf ? { tag: hit.tagName, cls: String(hit.className || "").slice(0, 80), text: (hit.textContent || "").slice(0, 40) } : null,
	};
})()`;

interface ProbeResult {
	found: boolean;
	visible?: boolean;
	cx?: number;
	cy?: number;
	rect?: { left: number; top: number; width: number; height: number };
	hitsSelf?: boolean;
	disabled?: boolean;
	blockedBy?: { tag: string; cls: string; text: string } | null;
}

export type KeyModifier = "alt" | "ctrl" | "meta" | "shift";

const MODIFIER_BITS: Record<KeyModifier, number> = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

const KEYS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
	Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	Escape: { key: "Escape", code: "Escape", vk: 27 },
	Tab: { key: "Tab", code: "Tab", vk: 9 },
	Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
	Delete: { key: "Delete", code: "Delete", vk: 46 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	Home: { key: "Home", code: "Home", vk: 36 },
	End: { key: "End", code: "End", vk: 35 },
	PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
	PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
	" ": { key: " ", code: "Space", vk: 32, text: " " },
	Space: { key: " ", code: "Space", vk: 32, text: " " },
};

export interface ClickOptions {
	timeoutMs?: number;
	/** 是否要求命中校验（elementFromPoint 必须落在目标上）。默认 true。 */
	requireHit?: boolean;
}

export interface PageOptions {
	device?: DeviceProfile;
	/** 截图目录（不存在时自动创建）；不传则 screenshot() 只返回 Buffer */
	shotDir?: string;
}

export class Page {
	constructor(
		readonly cdp: CdpClient,
		private readonly options: PageOptions = {},
	) {}

	get consoleMessages(): readonly ConsoleMessage[] {
		return this.cdp.consoleMessages;
	}

	get pageErrors(): readonly string[] {
		return this.cdp.pageErrors;
	}

	/** 允许用户切设备档案（真机 attach 模式下不要调用）。 */
	async useDevice(device: DeviceProfile): Promise<void> {
		this.options.device = device;
		await this.cdp.send("Emulation.setDeviceMetricsOverride", {
			width: device.width,
			height: device.height,
			deviceScaleFactor: device.deviceScaleFactor,
			mobile: device.mobile,
		});
		await this.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: device.touch, maxTouchPoints: device.touch ? 5 : 1 });
	}

	/** 启用必要的 CDP 域（页面事件/控制台/日志）。 */
	async enableDomains(): Promise<void> {
		await this.cdp.send("Page.enable");
		await this.cdp.send("Runtime.enable");
		try {
			await this.cdp.send("Log.enable");
		} catch {
			// 某些真机/受限目标不支持 Log 域，忽略
		}
	}

	async navigate(url: string, opts: { waitReady?: boolean; timeoutMs?: number } = {}): Promise<void> {
		await this.cdp.send("Page.navigate", { url });
		if (opts.waitReady !== false) await this.waitForLoad(opts.timeoutMs);
	}

	async reload(opts: { timeoutMs?: number } = {}): Promise<void> {
		await this.cdp.send("Page.reload", { ignoreCache: true });
		await this.waitForLoad(opts.timeoutMs);
	}

	async waitForLoad(timeoutMs = 15_000): Promise<void> {
		await this.cdp.waitFor(`document.readyState === "complete"`, timeoutMs, "page load complete");
	}

	evaluate<T>(expression: string): Promise<T> {
		return this.cdp.evaluate<T>(expression);
	}

	waitFor<T>(expression: string, timeoutMs = 10_000, label?: string): Promise<T> {
		return this.cdp.waitFor<T>(expression, timeoutMs, label ?? expression);
	}

	async text(): Promise<string> {
		return this.cdp.evaluate<string>(`document.body ? document.body.innerText : ""`);
	}

	async waitForText(text: string, timeoutMs = 10_000): Promise<void> {
		await poll(async () => (await this.text()).includes(text), { timeoutMs, label: `text ${JSON.stringify(text)}` });
	}

	/** 写入 localStorage（用于预置会话/主题等），需要页面已建立 origin。 */
	async setLocalStorage(values: Record<string, string>): Promise<void> {
		await this.cdp.evaluate(
			`(() => { const v = ${JSON.stringify(values)}; for (const k of Object.keys(v)) localStorage.setItem(k, v[k]); return true; })()`,
		);
	}

	private async probe(target: Target): Promise<ProbeResult> {
		return this.cdp.evaluate<ProbeResult>(PROBE_EXPR(target));
	}

	/** 等待目标出现且可见，返回几何/命中信息。 */
	async waitForTarget(target: Target, timeoutMs = 10_000): Promise<ProbeResult> {
		return poll(
			async () => {
				const p = await this.probe(target);
				return p.found && p.visible ? p : null;
			},
			{ timeoutMs, label: `element ${describeTarget(target)}` },
		);
	}

	/** 真实鼠标点击（Input 域，带遮挡校验）。动画中的位移/遮挡会在超时内重试。 */
	async click(target: Target, options: ClickOptions = {}): Promise<ProbeResult> {
		const timeoutMs = options.timeoutMs ?? 10_000;
		const deadline = Date.now() + timeoutMs;
		let last: ProbeResult | undefined;
		for (;;) {
			const probe = await this.probe(target);
			if (probe.found && probe.visible) {
				if (options.requireHit === false || probe.hitsSelf) {
					await this.clickAt(probe.cx!, probe.cy!);
					return probe;
				}
				last = probe;
			}
			if (Date.now() >= deadline) {
				if (!last) throw new Error(`Cannot click ${describeTarget(target)}: element not found or not visible`);
				throw new Error(
					`Cannot click ${describeTarget(target)}: covered by ${last.blockedBy ? `${last.blockedBy.tag}.${last.blockedBy.cls} "${last.blockedBy.text}"` : "another element"} at (${last.cx}, ${last.cy})`,
				);
			}
			await sleep(60);
		}
	}

	async clickAt(x: number, y: number): Promise<void> {
		const base = { x, y, button: "left", buttons: 1, clickCount: 1 };
		await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
		await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
		await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, buttons: 0 });
	}

	async hover(target: Target, timeoutMs = 10_000): Promise<ProbeResult> {
		const probe = await this.waitForTarget(target, timeoutMs);
		await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: probe.cx, y: probe.cy, button: "none", buttons: 0 });
		return probe;
	}

	/** 聚焦元素（真实 focus，不绕过输入管线）。 */
	async focus(target: Target, timeoutMs = 10_000): Promise<void> {
		await this.waitForTarget(target, timeoutMs);
		await this.cdp.evaluate(`(() => { const find = ${FIND_HELPER}; const el = find(${JSON.stringify(target)}); if (!el) return false; el.focus(); return true; })()`);
	}

	/** 向当前焦点插入文本（Input.insertText，支持 contenteditable / input / textarea）。 */
	async insertText(text: string): Promise<void> {
		await this.cdp.send("Input.insertText", { text });
	}

	/** 聚焦目标后输入文本。 */
	async typeText(target: Target, text: string, options: ClickOptions = {}): Promise<void> {
		await this.click(target, options);
		await this.insertText(text);
	}

	/** 发送一次真实按键（keyDown + keyUp），支持组合键。 */
	async press(key: string, options: { modifiers?: KeyModifier[]; times?: number } = {}): Promise<void> {
		const def = KEYS[key] ?? (key.length === 1 ? { key, code: `Key${key.toUpperCase()}`, vk: key.toUpperCase().charCodeAt(0), text: key } : undefined);
		if (!def) throw new Error(`Unsupported key: ${key}`);
		const modifiers = (options.modifiers ?? []).reduce((bits, name) => bits | MODIFIER_BITS[name], 0);
		const times = options.times ?? 1;
		for (let i = 0; i < times; i++) {
			const pressParams: Record<string, unknown> = {
				type: def.text ? "keyDown" : "rawKeyDown",
				key: def.key,
				code: def.code,
				windowsVirtualKeyCode: def.vk,
				nativeVirtualKeyCode: def.vk,
				modifiers,
			};
			if (def.text && modifiers === 0) pressParams.text = def.text;
			await this.cdp.send("Input.dispatchKeyEvent", pressParams);
			await this.cdp.send("Input.dispatchKeyEvent", {
				type: "keyUp",
				key: def.key,
				code: def.code,
				windowsVirtualKeyCode: def.vk,
				nativeVirtualKeyCode: def.vk,
				modifiers,
			});
		}
	}

	async screenshotBuffer(): Promise<Buffer> {
		const shot = await this.cdp.send("Page.captureScreenshot", { format: "png" });
		return Buffer.from(shot.data, "base64");
	}

	/** 截图落盘到 shotDir（或传入的绝对路径）。 */
	async screenshot(name: string): Promise<string> {
		const { mkdir, writeFile } = await import("node:fs/promises");
		const { isAbsolute, join } = await import("node:path");
		const buffer = await this.screenshotBuffer();
		const target = isAbsolute(name) ? name : join(this.options.shotDir ?? ".", `${name}.png`);
		const dir = target.slice(0, Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\")));
		if (dir) await mkdir(dir, { recursive: true });
		await writeFile(target, buffer);
		return target;
	}

	/** 交互元素清单（无障碍风格快照，比整页 HTML 更适合 AI/日志阅读）。 */
	async ariaSnapshot(): Promise<string> {
		return this.cdp.evaluate<string>(`(() => {
			const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
			const implicitRole = (el) => {
				const tag = el.tagName;
				if (tag === "BUTTON") return "button";
				if (tag === "A" && el.hasAttribute("href")) return "link";
				if (tag === "INPUT") return "textbox";
				if (tag === "TEXTAREA") return "textbox";
				if (tag === "SELECT") return "combobox";
				return "";
			};
			const nodes = [...document.querySelectorAll('[role],button,a,input,textarea,select,h1,h2,h3')];
			const lines = [];
			for (const el of nodes) {
				const r = el.getBoundingClientRect();
				if (r.width === 0 || r.height === 0) continue;
				const role = el.getAttribute("role") || implicitRole(el) || el.tagName.toLowerCase();
				const name = norm(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.textContent).slice(0, 60);
				const disabled = el.disabled || el.getAttribute("aria-disabled") === "true" ? " [disabled]" : "";
				lines.push(role + (name ? ' "' + name + '"' : "") + disabled + " @" + Math.round(r.left) + "," + Math.round(r.top));
			}
			return lines.slice(0, 200).join("\\n");
		})()`);
	}
}

function describeTarget(target: Target): string {
	if (typeof target === "string") return target;
	if ("selector" in target) return `${target.selector}${target.name ? ` name=${target.name}` : ""}`;
	if ("role" in target) return `role=${target.role}${target.name ? ` name=${target.name}` : ""}`;
	if ("testId" in target) return `testId=${target.testId}`;
	return `text=${target.text}`;
}
