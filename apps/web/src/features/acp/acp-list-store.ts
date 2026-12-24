import { useSyncExternalStore } from "react";
import { ACP_CHANGED_EVENT, ACP_CHAT_LIST_URL, ACP_TASK_LIST_URL, acpErrorText, getAcpJson, isAcpAbortError } from "./acp-client";
import type { AcpChatListResponse, AcpChatSummary, AcpTaskListResponse, AcpTaskSummary } from "./types";

/**
 * Shared polling store for ACP task + independent chat summaries (`/api/acp/tasks`, `/api/acp/chats`).
 *
 * The left sidebar section and the app shell (running-conversation shortcuts) both consume the same
 * read-only snapshot, so there is one shared poll with no duplicate requests. Polling starts with the first
 * subscriber and stops when the last one unsubscribes; chat mutation events (`app-acp-changed`) and manual
 * refreshes restart the loop immediately and abort any in-flight request.
 */

export interface AcpListsSnapshot {
	tasks: AcpTaskSummary[];
	chats: AcpChatSummary[];
	loaded: boolean;
	error: string | null;
}

const LIST_POLL_MS = 2500;
const INITIAL_SNAPSHOT: AcpListsSnapshot = { tasks: [], chats: [], loaded: false, error: null };

let snapshot: AcpListsSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();
let subscriberCount = 0;
let generation = 0;
let timer: number | undefined;
let controller: AbortController | null = null;

function emit(next: AcpListsSnapshot): void {
	if (
		next.loaded === snapshot.loaded &&
		next.error === snapshot.error &&
		next.tasks === snapshot.tasks &&
		next.chats === snapshot.chats
	) {
		return;
	}
	if (
		next.loaded === snapshot.loaded &&
		next.error === snapshot.error &&
		JSON.stringify(next.tasks) === JSON.stringify(snapshot.tasks) &&
		JSON.stringify(next.chats) === JSON.stringify(snapshot.chats)
	) {
		return;
	}
	snapshot = next;
	for (const listener of [...listeners]) listener();
}

async function loadOnce(gen: number): Promise<void> {
	const current = new AbortController();
	controller = current;
	const [taskResult, chatResult] = await Promise.allSettled([
		getAcpJson<AcpTaskListResponse>(ACP_TASK_LIST_URL, current.signal),
		getAcpJson<AcpChatListResponse>(ACP_CHAT_LIST_URL, current.signal),
	]);
	if (gen !== generation) return;
	controller = null;

	const failures: string[] = [];
	let nextTasks = snapshot.tasks;
	let nextChats = snapshot.chats;
	if (taskResult.status === "fulfilled") {
		nextTasks = Array.isArray(taskResult.value.tasks) ? taskResult.value.tasks : [];
	} else if (!isAcpAbortError(taskResult.reason)) {
		failures.push(`任务：${acpErrorText(taskResult.reason)}`);
	}
	if (chatResult.status === "fulfilled") {
		nextChats = Array.isArray(chatResult.value.chats) ? chatResult.value.chats : [];
	} else if (!isAcpAbortError(chatResult.reason)) {
		failures.push(`对话：${acpErrorText(chatResult.reason)}`);
	}
	let nextError = snapshot.error;
	if (failures.length === 0) {
		nextError = null;
	} else if (
		!(taskResult.status === "rejected" && isAcpAbortError(taskResult.reason)) &&
		!(chatResult.status === "rejected" && isAcpAbortError(chatResult.reason))
	) {
		nextError = failures.join("；");
	}
	emit({ tasks: nextTasks, chats: nextChats, error: nextError, loaded: true });
	if (gen === generation && subscriberCount > 0) {
		timer = window.setTimeout(() => {
			timer = undefined;
			void loadOnce(gen);
		}, LIST_POLL_MS);
	}
}

function stopTimer(): void {
	if (timer !== undefined) {
		window.clearTimeout(timer);
		timer = undefined;
	}
}

function restart(): void {
	stopTimer();
	controller?.abort();
	controller = null;
	const gen = ++generation;
	void loadOnce(gen);
}

function onChanged(): void {
	if (subscriberCount > 0) restart();
}

export function subscribeAcpLists(listener: () => void): () => void {
	listeners.add(listener);
	subscriberCount++;
	if (subscriberCount === 1) {
		window.addEventListener(ACP_CHANGED_EVENT, onChanged);
		restart();
	}
	return () => {
		if (!listeners.delete(listener)) return;
		subscriberCount--;
		if (subscriberCount === 0) {
			window.removeEventListener(ACP_CHANGED_EVENT, onChanged);
			generation++;
			stopTimer();
			controller?.abort();
			controller = null;
		}
	};
}

export function getAcpListsSnapshot(): AcpListsSnapshot {
	return snapshot;
}

/** Trigger an immediate refresh (no-op when nothing is subscribed). */
export function refreshAcpLists(): void {
	if (subscriberCount > 0) restart();
}

/** React hook subscribing a component to the shared ACP task/chat list snapshot. */
export function useAcpLists(): AcpListsSnapshot {
	return useSyncExternalStore(subscribeAcpLists, getAcpListsSnapshot, getAcpListsSnapshot);
}
