import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeAll } from "vitest";
import { resetI18nForTests } from "../src/i18n";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
	resetI18nForTests("zh-CN");
});

afterEach(() => {
	cleanup();
	resetI18nForTests("zh-CN");
	localStorage.clear();
});

// jsdom 缺失的浏览器 API 最小补齐
Object.defineProperty(window, "matchMedia", {
	writable: true,
	value: (query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener: () => {},
		removeListener: () => {},
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
	}),
});

globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;

globalThis.IntersectionObserver ??= class {
	root = null;
	rootMargin = "";
	thresholds = [];
	observe() {}
	unobserve() {}
	disconnect() {}
	takeRecords() { return []; }
} as unknown as typeof IntersectionObserver;

window.scrollTo ??= () => {};
Element.prototype.scrollTo ??= () => {};

// echarts/zrender 或画布预览若被意外渲染，避免 jsdom "Not implemented: getContext" 报错刷屏
if (typeof HTMLCanvasElement !== "undefined") {
	HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
}

if (!Element.prototype.scrollIntoView) {
	Element.prototype.scrollIntoView = () => {};
}

if (!URL.createObjectURL) {
	URL.createObjectURL = () => "blob:mock";
	URL.revokeObjectURL = () => {};
}
