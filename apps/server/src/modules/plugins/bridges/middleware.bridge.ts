import type { Express, NextFunction, Request, Response } from "express";

type ExpressMw = (req: Request, res: Response, next: NextFunction) => unknown;

interface MwEntry {
	owner: string;
	pathPrefix: string;
	fn: ExpressMw;
}

/**
 * 可热插拔 Express 中间件分发器：
 * 在 `app.ts` 只挂载一个常驻分发器（`/api` 或指定前缀），内部按 owner 增删条目，
 * 插件停用/重载立即摘除中间件，不污染 Express 内部 router.stack。
 */
export class MiddlewareBridge {
	private entries: MwEntry[] = [];

	register(owner: string, fn: unknown, opts?: { pathPrefix?: string }): () => void {
		if (typeof fn !== "function") throw new Error("Middleware must be a function");
		const prefix = (opts?.pathPrefix ?? "").trim();
		if (prefix && (!prefix.startsWith("/") || prefix.includes(".."))) {
			throw new Error(`Invalid middleware pathPrefix: ${prefix}`);
		}
		const entry: MwEntry = { owner, pathPrefix: prefix.replace(/\/$/, ""), fn: fn as ExpressMw };
		this.entries.push(entry);
		let done = false;
		return () => {
			if (done) return;
			done = true;
			const idx = this.entries.indexOf(entry);
			if (idx >= 0) this.entries.splice(idx, 1);
		};
	}

	disposeAll(owner?: string): void {
		if (owner === undefined) this.entries = [];
		else this.entries = this.entries.filter((e) => e.owner !== owner);
	}

	count(): number {
		return this.entries.length;
	}

	/** 返回挂载在 Express app 上的分发中间件。 */
	dispatch(): ExpressMw {
		return (req: Request, res: Response, next: NextFunction) => {
			const urlPath = (req.originalUrl || req.url).split("?")[0] ?? "";
			const chain = this.entries.filter((e) => !e.pathPrefix || urlPath.startsWith(e.pathPrefix)).map((e) => e.fn);
			const run = (pos: number, err?: unknown): void => {
				if (err) {
					next(err);
					return;
				}
				if (res.writableEnded) return;
				if (pos >= chain.length) {
					next();
					return;
				}
				let nextCalled = false;
				try {
					const out = chain[pos]!(req, res, (e?: unknown) => {
						if (nextCalled) return next(new Error("Plugin middleware called next() twice"));
						nextCalled = true;
						run(pos + 1, e);
					});
					if (out && typeof (out as Promise<unknown>).catch === "function") {
						(out as Promise<unknown>).catch((e) => next(e));
					}
				} catch (e) {
					next(e);
				}
			};
			run(0);
		};
	}

	mount(app: Express): void {
		app.use("/api", this.dispatch());
	}
}

export function mountPluginMiddleware(app: Express, manager: { middleware?: MiddlewareBridge }): void {
	if (!manager.middleware) return;
	// 挂到 /api 全局路径（Express 内部 req.url 会剥离 /api，dispatch 中改用 originalUrl 判断 pathPrefix）
	app.use(manager.middleware.dispatch());
}
