#!/usr/bin/env node
// Zero-dependency stdio MCP bridge injected into persistent ACP chat workers.
// Lets a running ACP agent talk directly to peer ACP chats (or the host main conversation)
// via the host loopback callback server, plus coordinate file claims.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const BASE_URL = (process.env.ACP_CHAT_BRIDGE_URL || "").trim();
const TOKEN = (process.env.ACP_CHAT_BRIDGE_TOKEN || "").trim();

export const ACP_BRIDGE_TOOL_DESCRIPTION = "You are an ACP chat session. This tool lets YOU talk DIRECTLY to other running ACP chat sessions (peer-to-peer, without the main agent relaying) and to the main user conversation.\n\n- Discover peers: action=\"list\" returns running ACP chats with their chatId, agent and status. Your own chatId is bound automatically.\n- Message another ACP session directly: action=\"send\", chatId=<peer chatId>, prompt=<your message>. The peer reply is delivered back to YOU automatically as an incoming message starting with [来自 ACP 会话 <chatId> ...] — you do not need the main agent to forward anything.\n- Reply to a peer message: when you receive a message prefixed with [来自 ACP 会话 <chatId> ...], send back with action=\"send\", chatId=<that chatId>, prompt=<your reply>.\n- Message the main user conversation: action=\"send\", targetConversation=true (or chatId=\"main\"), prompt=<message>. Delivers a message into the main conversation inbox (not auto-replied).\n- Create a new ACP session: action=\"start\", agent=<profile id>, prompt=<first message>. Prefer action=\"list\" + \"send\" when an existing session for that agent is already available.\n- Other actions: action=\"read\" (chatId, check history/replies), action=\"agents\" (available agent profiles to start).\n\nmode: \"steer\" (default) interrupts a busy recipient; use \"queue\" if your message is not urgent.\nMessages are sent asynchronously from this tool; after sending, finish your turn or continue your own work — replies are pushed to you. Always put the message body in prompt (not message).";

export const ACP_BRIDGE_SESSION_GUIDE = "[Host capability notice: direct ACP chat bridge]\nYou have an MCP tool named acp_chat (Claude Code: mcp__acp-bridge__acp_chat; Codex: namespace mcp__acp_bridge, tool acp_chat). It is provided by MCP server acp-bridge and is loaded ON DEMAND (deferred): if its schema is not callable yet, load it FIRST via ToolSearch (query select:mcp__acp-bridge__acp_chat) or tool_search (query acp_chat) before calling it. Its full usage is in its tool description once loaded.\nUse acp_chat whenever you should talk or work with other ACP agents/sessions directly, or report back to the main conversation:\n- Find peer sessions: action=\"list\" (returns chatId/agent/status of running ACP chats).\n- Talk to a peer directly (peer-to-peer, NO main agent relay needed): action=\"send\", chatId=<peer chatId>, prompt=<message>. Peer replies arrive back to you automatically as messages starting with [来自 ACP 会话 <chatId> ...]; reply to them with action=\"send\" to that chatId.\n- Send a message to the main user conversation: action=\"send\", targetConversation=true (or chatId=\"main\"), prompt=<message>.\n- Open a brand-new ACP session when none fits: action=\"start\", agent=<profile id>, prompt=<task>. Prefer list+send to reuse an existing peer session.\nAlways pass message text in prompt (NOT message) and the target session id in chatId. Do NOT use list_conversations / send_to_conversation — those belong to the main agent, not to you.";

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + String.fromCharCode(10));
}

function str(args, name, required = true) {
  const value = args?.[name];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (required) throw new Error("Missing required argument " + JSON.stringify(name));
  return undefined;
}

function num(args, name) {
  const value = args?.[name];
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function callBridge(args) {
  const response = await fetch(BASE_URL + "/acp-chat-bridge", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout((num(args, "timeoutSec") ?? 30) * 1000 + 20000),
  });
  const text = await response.text();
  const parsed = text.trim() ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(parsed.error || "HTTP " + response.status);
  return parsed.text;
}

const TOOLS = [
  {
    name: "acp_chat",
    description: ACP_BRIDGE_TOOL_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "send", "start", "read", "agents", "cancel", "respond", "config"], description: "list: discover peer ACP chatIds; send: message a peer ACP session or main conversation; start: create a new ACP session; read: read history/replies; agents: list available agent profiles." },
        chatId: { type: "string", description: "Recipient ACP session id (from action=list or a [来自 ACP 会话 <chatId>] message) for send/read/cancel. Omit only with targetConversation=true." },
        targetConversation: { type: "boolean", description: "With action=send, deliver to the main user conversation instead of a peer ACP chat." },
        agent: { type: "string", description: "ACP agent profile id for action=start (e.g. claude, codex)." },
        prompt: { type: "string", description: "Message or task text (for start/send). Put your message here, NOT in message." },
        mode: { type: "string", enum: ["steer", "queue"], description: "steer (default): interrupt recipient if busy; queue: append after current turn." },
        limit: { type: "number", description: "For read/list: max items." },
      },
      required: ["action"],
    },
  },
  {
    name: "claim_files",
    description: "Coordinate parallel file edits with other agents sharing this workspace. Call with action=claim and workspace-relative paths before modifying files; release when done.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["claim", "release", "list"] },
        paths: { type: "array", items: { type: "string" } },
        note: { type: "string", description: "Brief note of what you are doing with these files." },
      },
      required: ["action"],
    },
  },
];

async function runTool(name, args) {
  if (name === "claim_files") {
    return callBridge({ tool: "claim_files", input: { action: str(args, "action"), paths: Array.isArray(args?.paths) ? args.paths : undefined, note: typeof args?.note === "string" ? args.note : undefined } });
  }
  if (name !== "acp_chat") throw new Error("Unknown tool: " + name);
  // Inside a worker turn, always fire-and-forward so agent never blocks its own turn waiting on a peer.
  const payload = { ...args, wait: false };
  return callBridge(payload);
}

async function handleRequest(msg) {
  const id = msg.id;
  if (id === undefined || id === null) return;
  const method = typeof msg.method === "string" ? msg.method : "";
  const respond = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    if (method === "initialize") {
      respond({
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "app-acp-chat-bridge", version: "0.2.0" },
        instructions: ACP_BRIDGE_SESSION_GUIDE,
      });
      return;
    }
    if (method === "ping") {
      respond({});
      return;
    }
    if (method === "tools/list") {
      respond({ tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const params = msg.params && typeof msg.params === "object" ? msg.params : {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const text = await runTool(toolName, args);
        respond({ content: [{ type: "text", text: typeof text === "string" ? text : JSON.stringify(text, null, 2) }] });
      } catch (error) {
        respond({ content: [{ type: "text", text: "Error: " + (error instanceof Error ? error.message : String(error)) }], isError: true });
      }
      return;
    }
    fail(-32601, "Method not found: " + method);
  } catch (error) {
    fail(-32603, error instanceof Error ? error.message : String(error));
  }
}

function isMainEntry() {
	if (!process.argv[1]) return false;
	try { return import.meta.url === pathToFileURL(process.argv[1]).href; } catch { return false; }
}

if (isMainEntry()) {
	if (!BASE_URL || !TOKEN) {
	  console.error("chat-bridge MCP must be launched by the ACP component (missing callback URL/token)");
	  process.exit(1);
	}

	const inflight = new Set();
	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", (line) => {
	  const trimmed = line.trim();
	  if (!trimmed) return;
	  let msg;
	  try {
	    msg = JSON.parse(trimmed);
	  } catch {
	    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
	    return;
	  }
	  if (!msg || typeof msg !== "object") return;
	  const task = handleRequest(msg).finally(() => inflight.delete(task));
	  inflight.add(task);
	});
	rl.on("close", () => {
	  void Promise.allSettled([...inflight]).finally(() => process.exit(0));
	});

}
