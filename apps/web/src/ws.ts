import type { ServerEvent, TerminalServerMessage } from "@app/protocol";
import { clientPipeline } from "./plugins/pipeline";

type EventHandler = (event: ServerEvent) => void;
type StatusHandler = (connected: boolean) => void;
type TerminalHandler = (message: TerminalServerMessage) => void;

/** Single WebSocket client with auto-reconnect, conversation subscriptions and terminal channels. */
export class AppSocket {
	private ws: WebSocket | null = null;
	private readonly subscriptions = new Set<string>();
	private readonly eventHandlers = new Set<EventHandler>();
	private readonly statusHandlers = new Set<StatusHandler>();
	private readonly terminalHandlers = new Set<TerminalHandler>();
	private readonly terminalOpens = new Map<string, unknown>();
	private reconnectTimer: number | null = null;
	private connected = false;
	private started = false;

	start(): void {
		if (this.started) return;
		this.started = true;
		this.connect();
	}

	onEvent(handler: EventHandler): () => void {
		this.eventHandlers.add(handler);
		return () => this.eventHandlers.delete(handler);
	}

	onStatus(handler: StatusHandler): () => void {
		this.statusHandlers.add(handler);
		handler(this.connected);
		return () => this.statusHandlers.delete(handler);
	}

	onTerminal(handler: TerminalHandler): () => void {
		this.terminalHandlers.add(handler);
		return () => this.terminalHandlers.delete(handler);
	}

	subscribe(conversationId: string): void {
		if (this.subscriptions.has(conversationId)) return;
		this.subscriptions.add(conversationId);
		this.send({ type: "subscribe", conversationId });
	}

	unsubscribe(conversationId: string): void {
		if (!this.subscriptions.delete(conversationId)) return;
		this.send({ type: "unsubscribe", conversationId });
	}

	/** Send a raw control message (e.g. terminal_open / terminal_input). */
	sendRaw(payload: unknown): void {
		if (payload && typeof payload === "object") {
			const msg = payload as { type?: unknown; terminalId?: unknown };
			if (msg.type === "terminal_open" && typeof msg.terminalId === "string") {
				this.terminalOpens.set(msg.terminalId, payload);
			} else if (msg.type === "terminal_close" && typeof msg.terminalId === "string") {
				this.terminalOpens.delete(msg.terminalId);
			}
		}
		this.send(payload);
	}

	private connect(): void {
		const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
		this.ws = ws;
		ws.onopen = () => {
			this.setConnected(true);
			for (const conversationId of this.subscriptions) this.send({ type: "subscribe", conversationId });
			for (const open of this.terminalOpens.values()) this.send(open);
		};
		ws.onmessage = (msg) => {
			let parsed: any;
			try {
				parsed = JSON.parse(String(msg.data));
			} catch {
				return;
			}
			if (parsed && parsed.channel === "terminal") {
				for (const handler of [...this.terminalHandlers]) handler(parsed as TerminalServerMessage);
				return;
			}
			const piped = clientPipeline.runSync<ServerEvent>("ws:inbound", parsed as ServerEvent);
			if (!piped) return;
			for (const handler of [...this.eventHandlers]) handler(piped);
		};
		ws.onclose = () => {
			this.setConnected(false);
			if (this.ws === ws) this.ws = null;
			if (this.reconnectTimer === null) {
				this.reconnectTimer = window.setTimeout(() => {
					this.reconnectTimer = null;
					this.connect();
				}, 1200);
			}
		};
		ws.onerror = () => {
			try {
				ws.close();
			} catch {}
		};
	}

	private send(payload: unknown): void {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			try {
				this.ws.send(JSON.stringify(payload));
			} catch {}
		}
	}

	private setConnected(connected: boolean): void {
		if (this.connected === connected) return;
		this.connected = connected;
		for (const handler of [...this.statusHandlers]) handler(connected);
	}
}

export const socket = new AppSocket();
