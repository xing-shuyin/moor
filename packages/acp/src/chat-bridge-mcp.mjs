#!/usr/bin/env node
// Zero-dependency stdio MCP bridge injected into persistent ACP chat workers.
// Lets a running ACP agent talk directly to peer ACP chats (or the host main conversation)
// via the host loopback callback server, plus coordinate file claims.
import { createInterface } from "node:readline";

const BASE_URL = (process.env.ACP_CHAT_BRIDGE_URL || "").trim();
const TOKEN = (process.env.ACP_CHAT_BRIDGE_TOKEN || "").trim();

const ACP_BRIDGE_TOOL_DESCRIPTION = "You are an ACP chat session. This tool lets YOU talk DIRECTLY to other running ACP chat sessions (peer-to-peer, without the main agent relaying) and to the main user conversation.\n\n- Discover peers: action=\"list\" returns running ACP chats with their chatId, agent and status. Your own chatId is bound automatically.\n- Talk to a peer SYNCHRONOUSLY (recommended for multi-turn discussions): action=\"send\", chatId=<peer chatId>, prompt=<your message>, wait=true, timeoutSec=85. The peer's reply is returned INLINE in the tool result (fields reply / replyStatus) and is NOT pushed to you again later. If replyStatus is still running/queued (timedOut=true), call action=\"wait\" (chatId=<peer chatId>) or action=\"read\" to fetch the result.\n- Talk to a peer ASYNCHRONOUSLY: action=\"send\" with wait=false (default). The peer reply arrives later as a new message starting with [来自 ACP 会话 <chatId> ...]. Do NOT poll for that same reply while also waiting for the push — just finish your current turn, or use action=\"wait\" to block until it arrives (read-only; no duplicate turn). Reply to a pushed message with action=\"send\", chatId=<that chatId>, prompt=<your reply> (pushed turns do not auto-route your final text back, so call send explicitly). Pass noReply=true on send when a message needs no reply (e.g. acknowledgements/closing remarks) so you do not trigger extra turns.\n- NEVER wait for a reply with shell sleep or polling loops (bash sleep, ping, while-loops, repeated read calls): each sleep round is a whole extra model turn you pay for and it quantizes your latency to the sleep length. Either END YOUR TURN (the pushed reply starts a new turn and wakes you - the right choice when you have nothing else to do), or make ONE blocking call: action=\"wait\" (or send with wait=true), which returns the reply inline.\n- Delivery mode: mode defaults to \"queue\" for peer-to-peer sends (appends after the peer's current turn without interrupting it). Only pass mode=\"steer\" when you deliberately want to interrupt a busy peer.\n- Message the main user conversation: action=\"send\", targetConversation=true (or chatId=\"main\"), prompt=<message>. Delivers a message into the main conversation inbox (not auto-replied).\n- Create a new ACP session: action=\"start\", agent=<profile id>, prompt=<first message>, model=<optional model id>. Prefer action=\"list\" + \"send\" when an existing session for that agent is already available.\n- Other actions: action=\"wait\" (block until peer's current turn finishes), action=\"read\" (chatId, history/replies), action=\"agents\" (available profiles), action=\"cancel\", action=\"respond\", action=\"config\" (switch peer model with model=<model id>).\n\nAlways put the message body in prompt (NOT message). Your final assistant text auto-routes back ONLY for messages sent to you with wait=false (automatic reply routing); for pushed messages from a peer, reply explicitly via acp_chat send. Prefer wait=true for clean request-reply turns.";

const ACP_BRIDGE_SESSION_GUIDE = "[Host capability notice: direct ACP chat bridge]\nYou have an MCP tool named acp_chat (Claude Code: mcp__acp-bridge__acp_chat; Codex: namespace mcp__acp_bridge, tool acp_chat). It is provided by MCP server acp-bridge and is loaded ON DEMAND (deferred): if its schema is not callable yet, load it FIRST via ToolSearch (query select:mcp__acp-bridge__acp_chat) or tool_search (query acp_chat) before calling it. Its full usage is in its tool description once loaded.\nUse acp_chat to talk directly with peer ACP sessions (NO main agent relay):\n- Find peers: action=\"list\". Your own chatId is bound automatically — do NOT send to yourself.\n- Multi-turn dialogue (preferred): action=\"send\", chatId=<PEER chatId>, prompt=<message>, wait=true, timeoutSec=85. You get the peer's reply inline in the tool result (reply field) and can immediately send your next turn — no duplicate push, no polling loop. If timedOut=true, use action=\"wait\" to keep waiting. If the peer replies to you via a pushed [来自 ACP 会话 ...] message instead, reply to it with acp_chat action=\"send\" back to that chatId.\n- Fire-and-forget: wait=false (default). Replies arrive later as [来自 ACP 会话 ...] messages; do not poll AND wait for the push at the same time. Use noReply=true for pure acknowledgements.\n- Peer sends default to mode=\"queue\" (won't interrupt the peer); use mode=\"steer\" only to deliberately interrupt.\n- NEVER wait with shell sleep or polling loops (bash sleep, ping, while-loops): just END YOUR TURN - the pushed reply starts a new turn and wakes you. If you truly need the answer before continuing, make ONE blocking acp_chat call (action=\"wait\", or send with wait=true); never loop with sleep.\n- Report to the main user conversation: action=\"send\", targetConversation=true (or chatId=\"main\"), prompt=<message>.\nAlways pass message text in prompt (NOT message). Do NOT use list_conversations / send_to_conversation — those belong to the main agent, not to you.";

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
  const timeoutSec = num(args, "timeoutSec");
  const timeoutMs = timeoutSec !== undefined ? timeoutSec * 1000 + 20000 : 120000;
  const response = await fetch(BASE_URL + "/acp-chat-bridge", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(timeoutMs),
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
        action: { type: "string", enum: ["list", "send", "start", "wait", "read", "agents", "cancel", "respond", "approvals", "config"], description: "list: discover peer ACP chatIds; send: message a peer ACP session (wait=true for inline reply); wait: block until a peer's current turn finishes; start: create a new ACP session; read: read history/replies; config: switch model; agents: list available profiles." },
        chatId: { type: "string", description: "Recipient ACP session id (from action=list or a [来自 ACP 会话 <chatId>] message) for send/wait/read/cancel/config. Omit only with targetConversation=true." },
        targetConversation: { type: "boolean", description: "With action=send, deliver to the main user conversation instead of a peer ACP chat." },
        agent: { type: "string", description: "ACP agent profile id for action=start (e.g. claude, codex)." },
        model: { type: "string", description: "For start or action=config: model id or name to use (resolved against the agent's session model options)." },
        prompt: { type: "string", description: "Message or task text (for start/send). Put your message here, NOT in message." },
        wait: { type: "boolean", description: "For start/send: pass true to block and return the peer's reply INLINE in the tool result (no separate pushed reply). Default false (reply is pushed later as [来自 ACP 会话 ...])." },
        noReply: { type: "boolean", description: "For send with wait=false: send one-way without expecting an automatic reply back (use for acks/closing notes)." },
        timeoutSec: { type: "number", description: "For wait / send with wait=true: max seconds to wait (0-85, default 85). If timed out, call action=wait to continue waiting." },
        mode: { type: "string", enum: ["queue", "steer"], description: "queue (default for peer-to-peer bridge sends): append after recipient's current turn; steer: interrupt recipient's running turn." },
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
  // Peer-to-peer sends default to non-interrupting queue delivery unless caller explicitly picks steer.
  // Callers can opt into synchronous inline replies with wait=true (component skips auto-push in that case).
  const isPeerSend = args.action === "send" && !args.targetConversation && args.chatId !== "main";
  const payload = {
    ...args,
    ...(isPeerSend && args.mode === undefined ? { mode: "queue" } : {}),
  };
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
        serverInfo: { name: "app-acp-chat-bridge", version: "0.5.0" },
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
  const entry = process.argv[1] || "";
  return /(^|[\\/])chat-bridge-mcp\.mjs$/.test(entry);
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
