import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { GatewayError, errorMessage } from "./errors.js";
import type { GatewayManager, StartTaskInput } from "./manager.js";
import { VERSION } from "./version.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = `${JSON.stringify(payload)}\n`;
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		total += buf.length;
		if (total > MAX_BODY_BYTES) throw new GatewayError(413, "request body too large");
		chunks.push(buf);
	}
	if (chunks.length === 0) return {};
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (!text) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new GatewayError(400, "request body is not valid JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new GatewayError(400, "request body must be a JSON object");
	return parsed as Record<string, unknown>;
}

function bearerToken(req: IncomingMessage): string | null {
	const header = req.headers.authorization;
	if (!header) return null;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match ? match[1]!.trim() : null;
}

function optionalNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function decodeSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		throw new GatewayError(400, "invalid URL encoding");
	}
}

export function createGatewayServer(
	manager: GatewayManager,
	extraHandler?: (info: { req: IncomingMessage; res: ServerResponse; pathname: string; token: string | null; readBody: () => Promise<Record<string, unknown>> }) => Promise<boolean>,
): http.Server {
	const startedAt = Date.now();

	const server = http.createServer((req, res) => {
		void handleRequest(req, res).catch((error) => {
			if (res.headersSent) {
				res.end();
				return;
			}
			if (error instanceof GatewayError) {
				sendJson(res, error.status, { error: error.message });
				return;
			}
			console.error("[acp-gateway] request failed:", error);
			sendJson(res, 500, { error: errorMessage(error) });
		});
	});

	async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const method = (req.method ?? "GET").toUpperCase();
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);

		if (segments.length === 1 && segments[0] === "health") {
			if (method !== "GET") throw new GatewayError(405, "method not allowed");
			sendJson(res, 200, { ok: true, name: "app-acp-gateway", version: VERSION, uptimeSec: Math.floor((Date.now() - startedAt) / 1000) });
			return;
		}

		if (extraHandler) {
			const handled = await extraHandler({
				req,
				res,
				pathname: url.pathname,
				token: bearerToken(req),
				readBody: () => readJsonBody(req),
			});
			if (handled) return;
		}

		if (segments[0] !== "v1") throw new GatewayError(404, "not found");
		const token = bearerToken(req);
		const principal = token ? manager.authenticateToken(token) : null;
		if (!principal) {
			res.setHeader("WWW-Authenticate", "Bearer");
			throw new GatewayError(401, "unauthorized");
		}

		// /v1/profiles
		if (segments.length === 2 && segments[1] === "profiles") {
			if (method !== "GET") throw new GatewayError(405, "method not allowed");
			sendJson(res, 200, { profiles: manager.listProfiles() });
			return;
		}

		// /v1/tasks
		if (segments.length === 2 && segments[1] === "tasks") {
			if (method === "GET") {
				const limit = optionalNumber(url.searchParams.get("limit")) ?? 50;
				sendJson(res, 200, { tasks: manager.listTasks(principal, limit) });
				return;
			}
			if (method === "POST") {
				const body = await readJsonBody(req);
				const input: StartTaskInput = {
					agent: typeof body.agent === "string" ? body.agent : "",
					prompt: typeof body.prompt === "string" ? body.prompt : "",
					...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
					...(typeof body.parentTaskId === "string" ? { parentTaskId: body.parentTaskId } : {}),
				};
				const task = manager.startTask(principal, input);
				const waitSec = optionalNumber(body.waitSec);
				if (waitSec !== undefined && waitSec > 0) {
					const waited = await manager.waitTask(principal, task.id, waitSec);
					sendJson(res, 201, waited);
				} else {
					sendJson(res, 201, task);
				}
				return;
			}
			throw new GatewayError(405, "method not allowed");
		}

		// /v1/tasks/:id[/wait|/cancel]
		if (segments[1] === "tasks" && segments.length >= 3) {
			const taskId = segments[2]!;
			if (segments.length === 3) {
				if (method !== "GET") throw new GatewayError(405, "method not allowed");
				sendJson(res, 200, manager.getTask(principal, taskId));
				return;
			}
			if (segments.length === 4 && segments[3] === "wait") {
				if (method !== "POST") throw new GatewayError(405, "method not allowed");
				const body = await readJsonBody(req);
				const timeoutSec = optionalNumber(body.timeoutSec);
				sendJson(res, 200, await manager.waitTask(principal, taskId, timeoutSec));
				return;
			}
			if (segments.length === 4 && segments[3] === "cancel") {
				if (method !== "POST") throw new GatewayError(405, "method not allowed");
				const body = await readJsonBody(req);
				const cascade = body.cascade === undefined ? true : Boolean(body.cascade);
				sendJson(res, 200, manager.cancelTask(principal, taskId, cascade));
				return;
			}
		}

		// /v1/approvals
		if (segments.length === 2 && segments[1] === "approvals") {
			if (method !== "GET") throw new GatewayError(405, "method not allowed");
			const status = url.searchParams.get("status") ?? undefined;
			const taskId = url.searchParams.get("taskId") ?? undefined;
			sendJson(res, 200, { approvals: manager.listApprovals(principal, { status, taskId }) });
			return;
		}

		// /v1/approvals/:id/respond
		if (segments.length === 4 && segments[1] === "approvals" && segments[3] === "respond") {
			if (method !== "POST") throw new GatewayError(405, "method not allowed");
			if (principal.kind !== "main") throw new GatewayError(403, "delegate tokens cannot respond to approvals");
			const approvalId = segments[2]!;
			const body = await readJsonBody(req);
			const outcome = typeof body.outcome === "string" ? body.outcome : typeof body.optionId === "string" ? "selected" : "cancelled";
			const optionId = typeof body.optionId === "string" ? body.optionId : undefined;
			const approval = manager.respondApproval(approvalId, { outcome, optionId });
			sendJson(res, 200, approval);
			return;
		}

		throw new GatewayError(404, "not found");
	}

	return server;
}

export async function startGatewayServer(manager: GatewayManager): Promise<http.Server> {
	const server = createGatewayServer(manager);
	await new Promise<void>((resolvePromise, rejectPromise) => {
		const onError = (error: Error) => rejectPromise(new Error(`failed to listen on ${manager.config.host}:${manager.config.port}: ${error.message}`));
		server.once("error", onError);
		server.listen(manager.config.port, manager.config.host, () => {
			server.off("error", onError);
			resolvePromise();
		});
	});
	return server;
}

export async function stopGatewayServer(server: http.Server): Promise<void> {
	await new Promise<void>((resolvePromise) => {
		server.close(() => resolvePromise());
		server.closeAllConnections?.();
		// Do not let a stray keep-alive socket keep shutdown hanging.
		setTimeout(resolvePromise, 500).unref?.();
	});
}
