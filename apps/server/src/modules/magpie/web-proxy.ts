import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { Express, Request, Response } from "express";
import { describeError } from "../../infra/errors.js";
import { MAGPIE_WEB_PATH, MAGPIE_WEB_PREFIX, type MagpieWebHost } from "./web.js";

/** Headers that must not be relayed hop-to-hop. */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
]);

/**
 * Serve the magpie web UI under `/magpie/*` through the moor server.
 *
 * Must be mounted before the JSON body parser: proxied requests (uploads, form posts) are piped
 * through untouched. Because everything is served from the same origin and prefix, magpie's
 * relative asset/API paths keep working and the browser never needs direct access to the
 * magpie process (nor its key): the proxy signs in on the browser's behalf.
 */
export function registerMagpieWebProxy(app: Express, host: MagpieWebHost, authorize: (req: Request) => boolean): void {
	app.use(MAGPIE_WEB_PREFIX, (req: Request, res: Response) => {
		if (!authorize(req)) {
			res.status(401).json({ error: { code: "unauthorized", message: "需要登录 moor 才能访问 magpie 界面" } });
			return;
		}
		// Work from originalUrl: express strips the mount prefix from req.url, but the trailing
		// slash matters here — relative assets only resolve correctly under `/magpie/`.
		const rest = req.originalUrl.slice(MAGPIE_WEB_PREFIX.length);
		if (rest === "" || !rest.startsWith("/")) {
			res.redirect(302, MAGPIE_WEB_PATH);
			return;
		}
		const origin = host.upstream;
		if (!origin) {
			res.status(503).json({ error: { code: "magpie_web_unavailable", message: host.status().error ?? "magpie 网页界面尚未启动" } });
			return;
		}

		const signedIn = new RegExp(`(?:^|;\\s*)magpie_web_${upstreamPort(origin)}=`).test(req.headers.cookie ?? "");
		const wantsDocument = String(req.headers.accept ?? "").includes("text/html");
		let target = `${origin}${rest}`;
		if (!signedIn && wantsDocument) {
			target += `${rest.includes("?") ? "&" : "?"}k=${encodeURIComponent(host.authKey)}`;
		}

		let upstreamUrl: URL;
		try {
			upstreamUrl = new URL(target);
		} catch {
			res.status(400).json({ error: { code: "bad_request", message: "无法解析请求路径" } });
			return;
		}

		const proxyReq = httpRequest(
			{
				hostname: upstreamUrl.hostname,
				port: Number(upstreamUrl.port),
				path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
				method: req.method,
				headers: forwardRequestsHeaders(req, upstreamUrl),
			},
			(proxyRes: IncomingMessage) => {
				res.writeHead(proxyRes.statusCode ?? 502, forwardResponseHeaders(proxyRes.headers));
				proxyRes.pipe(res);
			},
		);
		proxyReq.on("error", (error) => {
			if (res.headersSent) {
				res.end();
				return;
			}
			res.status(502).json({ error: { code: "magpie_web_unreachable", message: `magpie 网页界面无响应：${describeError(error)}` } });
		});
		// Client gave up (iframe closed / navigation away): drop the upstream request too.
		res.on("close", () => {
			if (!res.writableEnded) proxyReq.destroy();
		});
		req.pipe(proxyReq);
	});
}

/**
 * Forward headers as the upstream page itself would send them.
 *
 * magpie's API answers only its own page: a POST carrying a foreign `Origin` or `Referer` (here the
 * moor origin the iframe runs on) is rejected with 403 "magpie's API answers magpie's own page only".
 * So `Origin` and `Referer` are rewritten onto the upstream origin, and `Sec-Fetch-Site` is marked
 * same-origin; CSRF is still covered by magpie's session cookie plus moor's login check at the proxy.
 */
function forwardRequestsHeaders(req: Request, upstream: URL): IncomingHttpHeaders {
	const origin = upstream.origin;
	const host = upstream.host;
	const headers: IncomingHttpHeaders = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined || HOP_BY_HOP.has(name)) continue;
		headers[name] = value;
	}
	headers.host = host;
	if (headers.origin !== undefined) headers.origin = origin;
	if (headers.referer !== undefined) {
		try {
			const ref = new URL(headers.referer);
			headers.referer = `${origin}${ref.pathname.startsWith(MAGPIE_WEB_PREFIX) ? ref.pathname.slice(MAGPIE_WEB_PREFIX.length) || "/" : ref.pathname}${ref.search}`;
		} catch {
			headers.referer = `${origin}/`;
		}
	}
	if (headers["sec-fetch-site"] !== undefined) headers["sec-fetch-site"] = "same-origin";
	return headers;
}

/** `magpie_web_<port>` is the cookie name magpie web hands out; it embeds the port it listens on. */
function upstreamPort(origin: string): string {
	try {
		return new URL(origin).port;
	} catch {
		return "";
	}
}

function forwardResponseHeaders(source: IncomingHttpHeaders): IncomingHttpHeaders {
	const headers: IncomingHttpHeaders = {};
	for (const [name, value] of Object.entries(source)) {
		if (value === undefined || HOP_BY_HOP.has(name)) continue;
		// magpie answers with root-relative redirects (`/`) — rebase them onto the proxy prefix.
		if (name === "location" && typeof value === "string" && value.startsWith("/") && !value.startsWith(MAGPIE_WEB_PREFIX)) {
			headers[name] = `${MAGPIE_WEB_PREFIX}${value}`;
			continue;
		}
		headers[name] = value;
	}
	return headers;
}
