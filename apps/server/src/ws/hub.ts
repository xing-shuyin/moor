import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import type { ServerEvent } from "@app/protocol";
import type { EventBus } from "../infra/events.js";
import { shouldDeliver } from "./delivery.js";

export interface WsClientHandle {
	readonly id: string;
	send(payload: unknown): void;
}

export interface WsHubHooks {
	verifyClient?(req: import("node:http").IncomingMessage): boolean;
	/** Non-event messages (terminal_*): handled by feature services through this hook. */
	onClientMessage?(client: WsClientHandle, message: any): void;
	onClientClose?(clientId: string): void;
}

interface ClientState {
	readonly id: string;
	readonly subscriptions: Set<string>;
	alive: boolean;
	readonly handle: WsClientHandle;
}

/** Single WebSocket gateway: clients subscribe to conversation ids; chat events are filtered per client. */
export function attachWsHub(server: Server, events: EventBus, hooks: WsHubHooks = {}): { close(): void } {
	const wss = new WebSocketServer({ noServer: true });
	const clients = new Map<WebSocket, ClientState>();

	server.on("upgrade", (req, socket, head) => {
		const url = req.url ?? "";
		if (!url.startsWith("/ws")) {
			socket.destroy();
			return;
		}
		if (hooks.verifyClient && !hooks.verifyClient(req)) {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			socket.destroy();
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
	});

	wss.on("connection", (ws: WebSocket) => {
		const id = randomUUID();
		const state: ClientState = {
			id,
			subscriptions: new Set(),
			alive: true,
			handle: {
				id,
				send: (payload) => {
					try {
						ws.send(JSON.stringify(payload));
					} catch {}
				},
			},
		};
		clients.set(ws, state);
		ws.on("pong", () => {
			state.alive = true;
		});
		ws.on("message", (raw) => {
			let msg: any;
			try {
				msg = JSON.parse(String(raw));
			} catch {
				return;
			}
			if (!msg || typeof msg !== "object") return;
			if (msg.type === "subscribe" && typeof msg.conversationId === "string") {
				state.subscriptions.add(msg.conversationId);
			} else if (msg.type === "unsubscribe" && typeof msg.conversationId === "string") {
				state.subscriptions.delete(msg.conversationId);
			} else if (typeof msg.type === "string" && msg.type.startsWith("terminal_")) {
				hooks.onClientMessage?.(state.handle, msg);
			}
		});
		ws.on("close", () => {
			clients.delete(ws);
			hooks.onClientClose?.(id);
		});
		ws.on("error", () => {
			clients.delete(ws);
			hooks.onClientClose?.(id);
		});
	});

	const unsubscribe = events.subscribe((event) => {
		for (const [ws, state] of clients) {
			if (ws.readyState !== WebSocket.OPEN) continue;
			if (!shouldDeliver(event, state.subscriptions)) continue;
			send(ws, event);
		}
	});

	const heartbeat = setInterval(() => {
		for (const [ws, state] of clients) {
			if (!state.alive) {
				ws.terminate();
				clients.delete(ws);
				continue;
			}
			state.alive = false;
			try {
				ws.ping();
			} catch {}
		}
	}, 30_000);

	return {
		close() {
			clearInterval(heartbeat);
			unsubscribe();
			for (const ws of clients.keys()) ws.close();
			wss.close();
		},
	};
}

function send(ws: WebSocket, event: ServerEvent): void {
	try {
		ws.send(JSON.stringify(event));
	} catch {}
}
