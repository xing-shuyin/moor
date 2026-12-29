import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import express, { type Express } from "express";
import { DEFAULT_APP_NAME, type HealthStatus } from "@app/protocol";
import { APP_VERSION } from "../config.js";
import { describeError, HttpError } from "../infra/errors.js";

export interface AppOptions {
	authorizeApi?: (req: express.Request) => boolean;
	readonly webDist: string;
	readonly appName?: string;
	/**
	 * Mounted before the JSON body parser — for reverse proxies that must forward request bodies
	 * untouched (a parsed JSON body would consume the stream).
	 */
	readonly preRoutes?: (app: Express) => void;
	readonly registerRoutes: (app: Express) => void;
}

/** Expose the configured app name to the web bundle without a build step. */
function injectRuntimeIdentity(html: string, appName: string): string {
	const script = `<script>window.__APP_NAME__=${JSON.stringify(appName).replace(/</g, "\\u003c")};</script>`;
	return html.includes("</head>") ? html.replace("</head>", `${script}</head>`) : `${script}${html}`;
}

export function createHttpApp(options: AppOptions): Express {
	const app = express();
	const appName = options.appName ?? DEFAULT_APP_NAME;
	app.disable("x-powered-by");
	options.preRoutes?.(app);
	app.use(express.json({ limit: "4mb" }));

	app.get("/api/health", (_req, res) => {
		const health: HealthStatus = {
			ok: true,
			name: appName,
			version: APP_VERSION,
			pid: process.pid,
			uptimeMs: Math.round(process.uptime() * 1000),
			time: Date.now(),
		};
		res.json(health);
	});

	app.use("/api", (req, res, next) => {
		if (!options.authorizeApi) return next();
		if (options.authorizeApi(req)) return next();
		res.status(401).json({ error: { code: "unauthorized", message: "需要输入 密码" } });
	});

	options.registerRoutes(app);

	app.use("/api", (_req, res) => {
		res.status(404).json({ error: { code: "not_found", message: "API route not found" } });
	});

	const indexHtmlPath = join(options.webDist, "index.html");
	if (existsSync(indexHtmlPath)) {
		app.use(express.static(options.webDist, { index: false }));
		app.use((req, res, next) => {
			if (req.method !== "GET") return next();
			// Read on each navigation rather than caching at boot: rebuilding the web bundle
			// while the server is running changes the hashed asset names in index.html.
			let html: string;
			try {
				html = injectRuntimeIdentity(readFileSync(indexHtmlPath, "utf8"), appName);
			} catch {
				return next();
			}
			res.type("html").send(html);
		});
	}

	// Body-parser and other middleware errors.
	app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
		if (res.headersSent) return;
		if (err?.type === "entity.parse.failed") {
			const detail = err instanceof Error && err.message ? `：${err.message}` : "";
			res.status(400).json({ error: { code: "invalid_json", message: `请求体不是合法 JSON${detail}` } });
			return;
		}
		if (err instanceof HttpError) {
			res.status(err.status).json({ error: { code: err.code, message: err.message } });
			return;
		}
		res.status(500).json({ error: { code: "internal_error", message: describeError(err) } });
	});

	return app;
}
